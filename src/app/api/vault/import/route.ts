import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import {
  encryptSecret,
  generateCodeId,
  getActiveKeyHex,
  getKeyFingerprint,
  shouldStoreHexcodeInDb,
} from "@/lib/crypto";
import {
  detectVaultCategory,
  extractDomainKey,
  getAppNameForDomain,
  normalizeWebsiteUrl,
} from "@/lib/domain";
import { serializeVaultDoc } from "@/lib/vault-serializer";
import { resolveOAuthProviderDomain } from "@/lib/oauth-links";
import {
  BackupError,
  decryptVaultBackup,
  verifyBackupContents,
} from "@/lib/backup-crypto";
import {
  importPayloadSchema,
  validateBackupEntries,
  type ImportEntry,
} from "@/lib/import-schema";
import { logVaultActivity } from "@/lib/activity";
import { prepareWallet } from "@/lib/vault-fields";
import { createFolder } from "@/lib/folders";
import { folderNameKey } from "@/lib/organize";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import type { StoredSecurityCode, VaultItemDTO } from "@/lib/vault-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

type MatchStatus = "new" | "exact_duplicate" | "conflict" | "invalid";

function norm(s: string | null | undefined): string {
  return (s || "").trim().toLowerCase();
}

function identitiesMatch(
  incoming: { email: string; username: string; label: string },
  existing: VaultItemDTO
): boolean {
  const inEmail = norm(incoming.email);
  const inUser = norm(incoming.username);
  const exEmail = norm(existing.email);
  const exUser = norm(existing.username);

  if (inEmail && exEmail && inEmail === exEmail) return true;
  if (inUser && exUser && inUser === exUser) return true;
  if (inEmail && exUser && inEmail === exUser) return true;
  if (inUser && exEmail && inUser === exEmail) return true;
  if (!inEmail && !inUser && !exEmail && !exUser) {
    return norm(incoming.label) === norm(existing.label);
  }
  return false;
}

function isExactDuplicate(
  incoming: ImportEntry,
  existing: VaultItemDTO
): boolean {
  if (incoming.authType !== existing.authType) return false;
  if (incoming.authType === "oauth") {
    return (
      norm(incoming.oauthProvider || "Google") ===
        norm(existing.oauthProvider || "Google") &&
      (incoming.totpSecret || "") === (existing.totpSecret || "")
    );
  }

  const samePassword = (incoming.password || "") === (existing.password || "");
  const sameTotp =
    (incoming.totpSecret || "").trim() === (existing.totpSecret || "").trim();
  const hasNewCodes = incoming.securityCodes.length > 0 && existing.securityCodes.length === 0;
  return samePassword && sameTotp && !hasNewCodes;
}

async function backupFailureResponse(err: unknown, userId: string) {
  if (err instanceof BackupError) {
    await logVaultActivity(userId, "backup_failed", `Backup restore rejected (${err.code})`);
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        guidance: err.guidance,
        ...(err.details ? { details: err.details } : {}),
      },
      { status: 400, headers: NO_CACHE }
    );
  }
  // Never echo unexpected error text (could contain request fragments).
  console.error("Backup restore failed:", err instanceof Error ? err.name : "unknown");
  return NextResponse.json(
    { error: "Could not read this backup.", code: "BACKUP_UNKNOWN" },
    { status: 500, headers: NO_CACHE }
  );
}

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const rl = await rateLimitResponse(RATE_RULES.backupImport, ctx.userId);
  if (rl) return rl;

  let body = await req.json().catch(() => null);
  let backupMeta: {
    version: 1 | 2;
    createdAt: string | null;
    checksumVerified: boolean;
    lockedAtExportCount: number;
  } | null = null;

  if (
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>).encryptedBackup === "string"
  ) {
    const b = body as Record<string, unknown>;
    try {
      // 1) format/version/header validation, 2) decrypt + authenticate,
      // 3) integrity checksum, 4) validate EVERY entry (all-or-nothing).
      const { plaintext, inspection } = await decryptVaultBackup(
        String(b.encryptedBackup),
        String(b.passphrase || "")
      );
      const verified = verifyBackupContents(plaintext, inspection);
      const validated = validateBackupEntries(verified.entries);
      backupMeta = {
        version: verified.version,
        createdAt: verified.createdAt,
        checksumVerified: verified.checksumVerified,
        lockedAtExportCount: validated.lockedAtExportCount,
      };
      body = {
        mode: b.mode || "preview",
        conflictStrategy: b.conflictStrategy || "skip",
        entries: validated.entries,
      };
    } catch (err) {
      return backupFailureResponse(err, ctx.userId);
    }
  }
  const parsed = importPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid import payload." },
      { status: 400, headers: NO_CACHE }
    );
  }

  const { mode, conflictStrategy, entries } = parsed.data;
  const { vaultItems } = await getVaultCollections();
  const existingDocs = await vaultItems
    .find({ ownerUserId: ctx.userId, $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] })
    .toArray();
  const existingItems = existingDocs.map((d) => serializeVaultDoc(d));

  // Also track within-file deduplication so importing a CSV with duplicate rows doesn't double-insert
  const seenInBatch = new Set<string>();

  interface EvaluatedRow {
    index: number;
    domainKey: string;
    appName: string;
    identity: string;
    authType: "password" | "oauth";
    status: MatchStatus;
    reason: string;
    matchedExistingId: string | null;
    entry: ImportEntry;
  }

  const evaluated: EvaluatedRow[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cleanUrl = normalizeWebsiteUrl(entry.url);
    const domainKey = extractDomainKey(cleanUrl);
    const appName = domainKey ? getAppNameForDomain(domainKey) : "Invalid";
    const identity = entry.email || entry.username || entry.label || appName;

    if (!domainKey) {
      evaluated.push({
        index: i,
        domainKey: "",
        appName: "Invalid URL",
        identity,
        authType: entry.authType,
        status: "invalid",
        reason: "Invalid website URL",
        matchedExistingId: null,
        entry,
      });
      continue;
    }

    const batchKey = `${domainKey}|${norm(entry.email)}|${norm(entry.username)}|${entry.authType}|${entry.password}`;
    if (seenInBatch.has(batchKey)) {
      evaluated.push({
        index: i,
        domainKey,
        appName,
        identity,
        authType: entry.authType,
        status: "exact_duplicate",
        reason: "Duplicate row inside uploaded file",
        matchedExistingId: null,
        entry,
      });
      continue;
    }
    seenInBatch.add(batchKey);

    const sameDomainExisting = existingItems.filter(
      (ex) => ex.domainKey === domainKey
    );
    const matched = sameDomainExisting.find((ex) =>
      identitiesMatch(
        { email: entry.email, username: entry.username, label: entry.label },
        ex
      )
    );

    if (!matched) {
      evaluated.push({
        index: i,
        domainKey,
        appName,
        identity,
        authType: entry.authType,
        status: "new",
        reason: sameDomainExisting.length > 0
          ? `Adds to existing ${appName} folder`
          : `Creates new ${appName} folder`,
        matchedExistingId: null,
        entry,
      });
      continue;
    }

    if (isExactDuplicate(entry, matched)) {
      evaluated.push({
        index: i,
        domainKey,
        appName,
        identity,
        authType: entry.authType,
        status: "exact_duplicate",
        reason: "Already present in your vault (exact match)",
        matchedExistingId: matched.id,
        entry,
      });
    } else {
      evaluated.push({
        index: i,
        domainKey,
        appName,
        identity,
        authType: entry.authType,
        status: "conflict",
        reason: "Same account exists with different password / TOTP / keys",
        matchedExistingId: matched.id,
        entry,
      });
    }
  }

  const summary = {
    total: evaluated.length,
    newCount: evaluated.filter((r) => r.status === "new").length,
    exactDuplicateCount: evaluated.filter((r) => r.status === "exact_duplicate")
      .length,
    conflictCount: evaluated.filter((r) => r.status === "conflict").length,
    invalidCount: evaluated.filter((r) => r.status === "invalid").length,
  };

  if (mode === "preview") {
    return NextResponse.json(
      {
        ok: true,
        summary,
        rows: evaluated.map((r) => ({
          index: r.index,
          domainKey: r.domainKey,
          appName: r.appName,
          identity: r.identity,
          authType: r.authType,
          status: r.status,
          reason: r.reason,
          hasTotp: Boolean(r.entry.totpSecret),
          codesCount: r.entry.securityCodes.length,
        })),
        ...(backupMeta ? { backup: backupMeta } : {}),
      },
      { headers: NO_CACHE }
    );
  }

  // COMMIT MODE: all-or-nothing. We first build every write, then apply them
  // with a compensating rollback so a failure can never leave a half-imported
  // vault (works on standalone MongoDB as well as replica sets).
  const activeHex = getActiveKeyHex();
  const keyFingerprint = getKeyFingerprint(activeHex);
  const storeHex = shouldStoreHexcodeInDb();
  const now = new Date();

  // Folders referenced by name: reuse existing, create missing ones. Created
  // folders are tracked so a failed import can remove them again.
  const folderIdByKey = new Map<string, string>();
  const createdFolderIds: string[] = [];
  {
    const { vaultFolders } = await getVaultCollections();
    const existingFolders = await vaultFolders.find({ ownerUserId: ctx.userId }).toArray();
    for (const f of existingFolders) folderIdByKey.set(String(f.nameKey), String(f._id));
    for (const row of evaluated) {
      if (row.status === "invalid" || row.status === "exact_duplicate") continue;
      const name = row.entry.folderName;
      if (!name || folderIdByKey.has(folderNameKey(name))) continue;
      const created = await createFolder(ctx.userId, name);
      if (created.ok) {
        folderIdByKey.set(folderNameKey(name), created.folder.id);
        createdFolderIds.push(created.folder.id);
      }
      // Over the folder limit or invalid name: the entry is still restored, just without a folder.
    }
  }

  let skippedCount = 0;
  const docsToInsert: Array<Record<string, unknown>> = [];
  const pendingUpdates: Array<{ id: ObjectId; set: Record<string, unknown> }> = [];

  for (const row of evaluated) {
    if (row.status === "invalid" || row.status === "exact_duplicate") {
      skippedCount += 1;
      continue;
    }

    const d = row.entry;
    const cleanUrl = normalizeWebsiteUrl(d.url);
    const codesNormalized = d.securityCodes.map((c) =>
      typeof c === "string"
        ? { code: c.trim(), used: false }
        : { code: c.code.trim(), used: Boolean(c.used) }
    );

    const encryptedCodes: StoredSecurityCode[] = codesNormalized
      .filter((c) => c.code)
      .map((c) => ({
        id: generateCodeId(),
        encryptedCode: encryptSecret(c.code),
        length: c.code.length,
        used: c.used,
        usedAt: c.used ? now : null,
        ...(storeHex ? { hexcode: activeHex } : {}),
      }));

    const cleanedCustomFields = d.customFields
      .filter((f) => f.label.trim() || f.value.trim())
      .map((f) => ({
        id: f.id || generateCodeId(),
        label: f.label.trim() || "Field",
        value: f.value,
        hidden: Boolean(f.hidden),
      }));
    const encryptedCustomFields =
      cleanedCustomFields.length > 0
        ? encryptSecret(JSON.stringify(cleanedCustomFields))
        : null;
    const walletPrepared =
      d.entryType === "card" && d.walletDetails && Object.keys(d.walletDetails).length > 0
        ? prepareWallet(d.walletKind, d.walletDetails, { lenient: true })
        : null;
    const folderId = d.folderName ? folderIdByKey.get(folderNameKey(d.folderName)) ?? null : null;
    const encryptedCardDetails =
      d.entryType === "card" && d.cardDetails
        ? encryptSecret(JSON.stringify(d.cardDetails))
        : null;

    if (row.status === "conflict") {
      if (conflictStrategy === "skip") {
        skippedCount += 1;
        continue;
      }

      if (
        conflictStrategy === "update" &&
        row.matchedExistingId &&
        ObjectId.isValid(row.matchedExistingId)
      ) {
        const updates: Record<string, unknown> = {
          updatedAt: now,
          keyFingerprint,
          ...(storeHex ? { hexcode: activeHex } : {}),
        };
        if (d.authType === "oauth") {
          updates.authType = "oauth";
          updates.oauthProvider = d.oauthProvider || "Google";
          updates.encryptedPassword = null;
        } else if (d.password) {
          updates.authType = "password";
          updates.encryptedPassword = encryptSecret(d.password);
        }
        if (d.totpSecret) {
          updates.encryptedTotpSecret = encryptSecret(d.totpSecret);
        }
        if (d.notes) {
          updates.encryptedNotes = encryptSecret(d.notes);
        }
        if (encryptedCodes.length > 0) {
          updates.securityCodes = encryptedCodes;
        }
        if (encryptedCustomFields) updates.encryptedCustomFields = encryptedCustomFields;
        if (walletPrepared?.ok) {
          updates.walletKind = walletPrepared.wallet.walletKind;
          updates.encryptedCardDetails = walletPrepared.wallet.encryptedCardDetails;
          updates.encryptedWalletDetails = walletPrepared.wallet.encryptedWalletDetails;
        } else if (encryptedCardDetails) {
          updates.encryptedCardDetails = encryptedCardDetails;
        }
        if (d.tags.length > 0) updates.tags = d.tags;
        if (folderId) updates.folderId = folderId;
        if (d.entryType === "note" && d.noteFormat === "markdown") updates.noteFormat = "markdown";

        pendingUpdates.push({ id: new ObjectId(row.matchedExistingId), set: updates });
        continue;
      }
      // If conflictStrategy === "duplicate", fall through and insert as new!
    }

    docsToInsert.push({
      _id: new ObjectId(),
      ownerUserId: ctx.userId,
      entryType: d.entryType,
      domainKey: row.domainKey,
      appName: row.appName,
      label: d.label.trim() || row.appName,
      url: cleanUrl,
      authType: d.authType,
      oauthProvider:
        d.authType === "oauth" ? d.oauthProvider.trim() || "Google" : null,
      oauthProviderDomain:
        d.authType === "oauth"
          ? (d.oauthProviderDomain.trim().toLowerCase() || resolveOAuthProviderDomain({ oauthProvider: d.oauthProvider.trim() || "Google", oauthProviderDomain: null }) || null)
          : null,
      oauthLinkedItemId: null,
      category:
        d.category === "personal" || d.category === "other"
          ? detectVaultCategory(row.domainKey, row.appName, d.label, d.entryType)
          : d.category,
      hasPasskey: Boolean(d.hasPasskey),
      email: d.email.trim() || null,
      username: d.authType === "oauth" ? null : d.username.trim() || null,
      encryptedPassword:
        d.authType === "oauth"
          ? null
          : d.password
            ? encryptSecret(d.password)
            : null,
      encryptedTotpSecret: d.totpSecret ? encryptSecret(d.totpSecret) : null,
      securityCodes: encryptedCodes,
      encryptedCustomFields,
      encryptedCardDetails: walletPrepared?.ok ? walletPrepared.wallet.encryptedCardDetails : encryptedCardDetails,
      walletKind: d.entryType === "card" ? (walletPrepared?.ok ? walletPrepared.wallet.walletKind : "card") : null,
      encryptedWalletDetails: walletPrepared?.ok ? walletPrepared.wallet.encryptedWalletDetails : null,
      tags: d.tags,
      folderId,
      noteFormat: d.entryType === "note" ? d.noteFormat : "plain",
      encryptedNotes: d.notes ? encryptSecret(d.notes) : null,
      favorite: Boolean(d.favorite),
      keyFingerprint,
      ...(storeHex ? { hexcode: activeHex } : {}),
      deletedAt: null,
      archivedAt: d.archived ? now : null,
      createdAt: now,
      updatedAt: now,
    });
  }

  const insertedIds: ObjectId[] = docsToInsert.map((doc) => doc._id as ObjectId);
  const snapshots = pendingUpdates.length
    ? await vaultItems
        .find({
          _id: { $in: pendingUpdates.map((u) => u.id) },
          ownerUserId: ctx.userId,
        })
        .toArray()
    : [];

  try {
    if (docsToInsert.length > 0) {
      await vaultItems.insertMany(docsToInsert, { ordered: true });
    }
    for (const u of pendingUpdates) {
      const res = await vaultItems.updateOne(
        { _id: u.id, ownerUserId: ctx.userId },
        { $set: u.set }
      );
      if (res.matchedCount !== 1) {
        throw new Error("Update target vanished during import");
      }
    }
  } catch (err) {
    // Compensate: remove everything we inserted, restore everything we updated.
    let rolledBack = true;
    try {
      if (insertedIds.length > 0) {
        await vaultItems.deleteMany({ _id: { $in: insertedIds }, ownerUserId: ctx.userId });
      }
      for (const snap of snapshots) {
        await vaultItems.replaceOne({ _id: snap._id, ownerUserId: ctx.userId }, snap);
      }
      if (createdFolderIds.length > 0) {
        const { vaultFolders } = await getVaultCollections();
        await vaultFolders.deleteMany({
          _id: { $in: createdFolderIds.map((fid) => new ObjectId(fid)) },
          ownerUserId: ctx.userId,
        });
      }
    } catch {
      rolledBack = false;
    }
    console.error(
      "Vault import commit failed:",
      err instanceof Error ? err.name : "unknown",
      rolledBack ? "(rolled back)" : "(ROLLBACK INCOMPLETE)"
    );
    await logVaultActivity(
      ctx.userId,
      "backup_failed",
      rolledBack ? "Import failed and was rolled back" : "Import failed; rollback incomplete"
    );
    return NextResponse.json(
      {
        error: rolledBack
          ? "The import could not be completed, so nothing was changed. Your vault is exactly as it was."
          : "The import failed and automatic cleanup was incomplete. Run a preview import to check your vault for duplicates before retrying.",
        code: "IMPORT_FAILED",
        rolledBack,
      },
      { status: 500, headers: NO_CACHE }
    );
  }

  const importedCount = docsToInsert.length;
  const updatedCount = pendingUpdates.length;

  if (backupMeta) {
    await logVaultActivity(
      ctx.userId,
      "backup_import",
      `Restored encrypted backup: ${importedCount} added, ${updatedCount} updated, ${skippedCount} skipped`
    );
  }

  return NextResponse.json(
    {
      ok: true,
      importedCount,
      updatedCount,
      skippedCount,
      summary,
      ...(backupMeta ? { backup: backupMeta } : {}),
    },
    { headers: NO_CACHE }
  );
}
