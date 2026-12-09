import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import {
  decryptSecretWithKey,
  decryptWithFallback,
  encryptSecretWithKey,
  getActiveKeyHex,
  getKeyFingerprint,
  normalizeHexKey,
  shouldStoreHexcodeInDb,
} from "@/lib/crypto";
import type { StoredSecurityCode } from "@/lib/vault-types";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reencryptSchema = z.object({
  /** Optional: paste an old 64-char hex key to rescue locked entries that didn't have a stored `hexcode` */
  oldHexKey: z.string().trim().max(256).optional(),
});

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const body = await req.json().catch(() => ({}));
  const parsed = reencryptSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const manualOldHex = parsed.data.oldHexKey
    ? normalizeHexKey(parsed.data.oldHexKey)
    : null;
  const activeHex = getActiveKeyHex();
  const activeFingerprint = getKeyFingerprint(activeHex);
  const storeHex = shouldStoreHexcodeInDb();

  const { vaultItems } = await getVaultCollections();
  const docs = await vaultItems.find({ ownerUserId: ctx.userId }).toArray();

  let migratedCount = 0;
  let stillLockedCount = 0;

  const tryDecode = (
    payload: string | null | undefined,
    docHex: string | null
  ): { value: string | null; needsReencrypt: boolean; failed: boolean } => {
    if (!payload) return { value: null, needsReencrypt: false, failed: false };

    const auto = decryptWithFallback(payload, docHex);
    if (auto.source === "primary") {
      return { value: auto.value, needsReencrypt: false, failed: false };
    }
    if (auto.source === "db_hexcode" || auto.source === "legacy_env") {
      return { value: auto.value, needsReencrypt: true, failed: false };
    }
    if (manualOldHex) {
      const rescued = decryptSecretWithKey(payload, manualOldHex);
      if (rescued !== null) {
        return { value: rescued, needsReencrypt: true, failed: false };
      }
    }
    return { value: null, needsReencrypt: false, failed: true };
  };

  for (const doc of docs) {
    const docHex =
      typeof doc.hexcode === "string" && doc.hexcode.trim()
        ? doc.hexcode.trim()
        : null;

    const pwd = tryDecode(
      doc.encryptedPassword ? String(doc.encryptedPassword) : null,
      docHex
    );
    const totp = tryDecode(
      doc.encryptedTotpSecret ? String(doc.encryptedTotpSecret) : null,
      docHex
    );
    const notes = tryDecode(
      doc.encryptedNotes ? String(doc.encryptedNotes) : null,
      docHex
    );
    const cf = tryDecode(
      doc.encryptedCustomFields ? String(doc.encryptedCustomFields) : null,
      docHex
    );
    const card = tryDecode(
      doc.encryptedCardDetails ? String(doc.encryptedCardDetails) : null,
      docHex
    );
    // Wallet details (bank / identity / other) must be rotated with the rest,
    // otherwise they would stay encrypted under the OLD key while the entry is
    // stamped with the new key fingerprint.
    const wallet = tryDecode(
      doc.encryptedWalletDetails ? String(doc.encryptedWalletDetails) : null,
      docHex
    );

    let anyFailed =
      pwd.failed || totp.failed || notes.failed || cf.failed || card.failed || wallet.failed;
    let anyNeedsReencrypt =
      pwd.needsReencrypt ||
      totp.needsReencrypt ||
      notes.needsReencrypt ||
      cf.needsReencrypt ||
      card.needsReencrypt ||
      wallet.needsReencrypt ||
      doc.keyFingerprint !== activeFingerprint ||
      (storeHex && docHex !== activeHex);

    const rawCodes: StoredSecurityCode[] = Array.isArray(doc.securityCodes)
      ? (doc.securityCodes as StoredSecurityCode[])
      : [];

    const nextCodes: StoredSecurityCode[] = rawCodes.map((c) => {
      const codeHex =
        typeof c.hexcode === "string" && c.hexcode.trim()
          ? c.hexcode.trim()
          : docHex;
      const dec = tryDecode(c.encryptedCode, codeHex);
      if (dec.failed) {
        anyFailed = true;
        return c;
      }
      if (dec.needsReencrypt || (storeHex && c.hexcode !== activeHex)) {
        anyNeedsReencrypt = true;
      }
      if (dec.value !== null && (dec.needsReencrypt || c.hexcode !== activeHex)) {
        return {
          ...c,
          encryptedCode: encryptSecretWithKey(dec.value, activeHex),
          ...(storeHex ? { hexcode: activeHex } : {}),
        };
      }
      return c;
    });

    if (anyFailed) {
      stillLockedCount += 1;
      // Still migrate any fields that DID decode if possible? Safer: skip partial failure so we don't overwrite doc.hexcode
      continue;
    }

    if (anyNeedsReencrypt) {
      const updates: Record<string, unknown> = {
        keyFingerprint: activeFingerprint,
        updatedAt: new Date(),
      };
      if (storeHex) updates.hexcode = activeHex;
      if (pwd.value !== null) {
        updates.encryptedPassword = encryptSecretWithKey(pwd.value, activeHex);
      }
      if (totp.value !== null) {
        updates.encryptedTotpSecret = encryptSecretWithKey(
          totp.value,
          activeHex
        );
      }
      if (notes.value !== null) {
        updates.encryptedNotes = encryptSecretWithKey(notes.value, activeHex);
      }
      if (cf.value !== null) {
        updates.encryptedCustomFields = encryptSecretWithKey(
          cf.value,
          activeHex
        );
      }
      if (card.value !== null) {
        updates.encryptedCardDetails = encryptSecretWithKey(
          card.value,
          activeHex
        );
      }
      if (wallet.value !== null) {
        updates.encryptedWalletDetails = encryptSecretWithKey(wallet.value, activeHex);
      }
      if (rawCodes.length > 0) {
        updates.securityCodes = nextCodes;
      }

      await vaultItems.updateOne({ _id: doc._id }, { $set: updates });
      migratedCount += 1;
    }
  }

  if (migratedCount > 0) {
    await logVaultActivity(
      ctx.userId,
      "reencrypt",
      `Re-encrypted ${migratedCount} entry(ies) with active key`
    );
  }

  return NextResponse.json({
    ok: true,
    migratedCount,
    stillLockedCount,
    activeKeyFingerprint: activeFingerprint,
  });
}
