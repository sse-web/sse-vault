import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import {
  BackupError,
  MAX_BACKUP_FILE_CHARS,
  decryptVaultBackup,
  inspectBackupEnvelope,
  verifyBackupContents,
} from "@/lib/backup-crypto";
import { validateBackupEntries } from "@/lib/import-schema";
import { logVaultActivity } from "@/lib/activity";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

const bodySchema = z.object({
  encryptedBackup: z.string().min(2).max(MAX_BACKUP_FILE_CHARS),
  // Optional: without a passphrase only the header (format/version) is checked.
  passphrase: z.string().max(200).optional(),
});

/**
 * POST /api/vault/backup/verify
 * Verifies a .ssevault file WITHOUT importing anything:
 *   - always: format + version + header validation (no passphrase needed)
 *   - with passphrase: key check, authenticated decryption, integrity checksum
 *     and validation of every entry. Reports counts only, never entry contents.
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.backupVerify, ctx.userId);
  if (limited) return limited;

  const parsedBody = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: "Choose a .ssevault backup file to verify.", code: "BACKUP_MALFORMED" },
      { status: 400, headers: NO_CACHE }
    );
  }
  const { encryptedBackup, passphrase } = parsedBody.data;

  try {
    const inspection = inspectBackupEnvelope(encryptedBackup);
    const header = {
      version: inspection.version,
      createdAt: inspection.createdAt,
      declaredEntryCount: inspection.entryCount,
      legacyFormat: inspection.version === 1,
    };

    if (!passphrase || !passphrase.trim()) {
      return NextResponse.json(
        { ok: true, stage: "header", header, verified: false },
        { headers: NO_CACHE }
      );
    }

    const { plaintext } = await decryptVaultBackup(encryptedBackup, passphrase);
    const contents = verifyBackupContents(plaintext, inspection);
    const validated = validateBackupEntries(contents.entries);

    await logVaultActivity(
      ctx.userId,
      "backup_verify",
      `Verified a backup file (${validated.entries.length} entries, no changes made)`
    );

    return NextResponse.json(
      {
        ok: true,
        stage: "full",
        verified: true,
        header,
        integrity: {
          checksumVerified: contents.checksumVerified,
          note: contents.checksumVerified
            ? "Encryption, checksum and entry count all verified."
            : "Encryption verified. This older backup format has no checksum, so content integrity relies on the encryption tag only.",
        },
        contents: {
          exportedAt: contents.exportedAt,
          entryCount: validated.entries.length,
          logins: validated.typeCounts.login,
          notes: validated.typeCounts.note,
          cards: validated.typeCounts.card,
          lockedAtExportCount: validated.lockedAtExportCount,
        },
      },
      { headers: NO_CACHE }
    );
  } catch (err) {
    if (err instanceof BackupError) {
      await logVaultActivity(ctx.userId, "backup_failed", `Backup verification failed (${err.code})`);
      if (err.code === "BACKUP_WRONG_PASSPHRASE" || err.code === "BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED") {
        await maybeAlertRepeatedBackupFailures(ctx);
      }
      return NextResponse.json(
        {
          ok: false,
          error: err.message,
          code: err.code,
          guidance: err.guidance,
          ...(err.details ? { details: err.details } : {}),
        },
        { status: 400, headers: NO_CACHE }
      );
    }
    // Do not echo arbitrary error text: it could contain request fragments.
    console.error("POST /api/vault/backup/verify failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not verify this backup.", code: "BACKUP_UNKNOWN" },
      { status: 500, headers: NO_CACHE }
    );
  }
}

/** 5+ wrong backup passphrases in 10 minutes is worth telling the owner about. */
async function maybeAlertRepeatedBackupFailures(ctx: { userId: string; email: string; name: string }) {
  try {
    const { checkRateLimit } = await import("@/lib/rate-limit");
    const r = await checkRateLimit({ scope: "backup-wrong-passphrase", limit: 5, windowMs: 10 * 60 * 1000 }, ctx.userId);
    if (!r.allowed) {
      void notify({
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        type: "suspicious_activity",
        dedupeKey: `backup_wrong_pass:${Math.floor(Date.now() / 3_600_000)}`,
        title: "Repeated wrong backup passphrases",
        body: "Several wrong passphrases were entered while opening an encrypted backup. If this was not you, sign out unknown devices.",
      });
    }
  } catch {
    /* best effort */
  }
}
