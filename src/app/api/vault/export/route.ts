import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { serializeVaultDoc } from "@/lib/vault-serializer";
import { serializeVaultItemsToCsv } from "@/lib/import-parser";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { notify } from "@/lib/notifications";
import {
  BackupError,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  buildBackupPlaintext,
  encryptVaultBackup,
} from "@/lib/backup-crypto";
import { logVaultActivity } from "@/lib/activity";
import { sendVaultExportAlertEmail } from "@/lib/sse-email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function maybeSendExportAlert(params: {
  userId: string;
  email: string;
  name: string;
  format: string;
  count: number;
}) {
  try {
    const { vaultPinConfigs } = await getVaultCollections();
    const cfg = await vaultPinConfigs.findOne({ ownerUserId: params.userId });
    if (cfg?.emailAlertsEnabled === false) return;
    const h = await headers().catch(() => null);
    const clientLabel =
      h?.get("x-sse-client") === "native"
        ? "SSE Vault Android App"
        : "SSE Vault Web Browser";
    void sendVaultExportAlertEmail({
      to: params.email,
      name: params.name,
      format: params.format,
      count: params.count,
      clientLabel,
    });
  } catch {
    /* non-fatal */
  }
}

async function loadExportEntries(ownerUserId: string, rawIds?: string[]) {
  const { vaultItems } = await getVaultCollections();
  const filter: Record<string, unknown> = {
    ownerUserId,
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  };
  if (rawIds && rawIds.length > 0) {
    const oids = rawIds
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (oids.length > 0) filter._id = { $in: oids };
  }
  const docs = await vaultItems
    .find(filter)
    .sort({ domainKey: 1, updatedAt: -1 })
    .toArray();
  // Folder ids are meaningless in another account, so backups carry the folder NAME.
  const { vaultFolders } = await getVaultCollections();
  const folderDocs = await vaultFolders.find({ ownerUserId }).toArray();
  const folderNames = new Map(folderDocs.map((f) => [String(f._id), String(f.name)]));
  return docs.map((d) => {
    const dto = serializeVaultDoc(d);
    return { ...dto, folderName: dto.folderId ? folderNames.get(dto.folderId) ?? null : null };
  });
}

export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const { searchParams } = new URL(req.url);
  const format = (searchParams.get("format") || "json").toLowerCase();
  const idsParam = (searchParams.get("ids") || "").trim();
  const ids = idsParam ? idsParam.split(",").filter(Boolean) : undefined;

  const serialized = await loadExportEntries(ctx.userId, ids);
  const stamp = new Date().toISOString().slice(0, 10);

  await logVaultActivity(
    ctx.userId,
    "export",
    `Exported ${serialized.length} item(s) as ${format.toUpperCase()}`
  );
  void notify({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    type: "backup_exported",
    dedupeKey: `backup_exported_plain:${Math.floor(Date.now() / 600_000)}`,
    title: "An unencrypted export was downloaded",
    body: "A plain-text (unencrypted) export of your vault was downloaded. If you did not do this, sign out unknown devices and change your Vault PIN.",
  });
  void maybeSendExportAlert({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    format,
    count: serialized.length,
  });

  if (format === "csv") {
    const csv = serializeVaultItemsToCsv(serialized);
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="sse-vault-passwords-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const payload = {
    exportedAt: new Date().toISOString(),
    owner: { name: ctx.name, email: ctx.email },
    totalEntries: serialized.length,
    entries: serialized,
  };

  return new NextResponse(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="sse-vault-backup-${stamp}.json"`,
      "Cache-Control": "no-store",
    },
  });
}

const encryptedExportSchema = z.object({
  passphrase: z
    .string()
    .min(
      MIN_BACKUP_PASSPHRASE_LENGTH,
      `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    )
    .max(200),
  ids: z.array(z.string()).max(500).optional(),
});

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const body = await req.json().catch(() => null);
  const parsed = encryptedExportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid passphrase." },
      { status: 400 }
    );
  }

  const rl = await rateLimitResponse(RATE_RULES.backupExport, ctx.userId);
  if (rl) return rl;

  const serialized = await loadExportEntries(ctx.userId, parsed.data.ids);
  const stamp = new Date().toISOString().slice(0, 10);
  const plaintext = buildBackupPlaintext({
    entries: serialized,
    owner: { name: ctx.name, email: ctx.email },
  });

  let envelope;
  try {
    envelope = await encryptVaultBackup(plaintext, parsed.data.passphrase, {
      entryCount: serialized.length,
    });
  } catch (err) {
    if (err instanceof BackupError) {
      return NextResponse.json(
        { error: err.message, code: err.code, guidance: err.guidance },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    console.error("Encrypted export failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not create the encrypted backup." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  await logVaultActivity(
    ctx.userId,
    "backup_export",
    `Exported ${serialized.length} item(s) as encrypted .ssevault backup (v${envelope.version})`
  );
  // Only the TIMESTAMP is recorded (used by the Security Dashboard to nudge
  // users who have never made a backup). No content, no passphrase.
  try {
    const { vaultPinConfigs } = await getVaultCollections();
    await vaultPinConfigs.updateOne(
      { ownerUserId: ctx.userId },
      { $set: { lastEncryptedBackupAt: new Date() } }
    );
  } catch {
    /* non-fatal */
  }
  void notify({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    type: "backup_exported",
    dedupeKey: `backup_exported_enc:${Math.floor(Date.now() / 600_000)}`,
    title: "An encrypted backup was created",
    body: "An encrypted .ssevault backup of your vault was downloaded. If you did not do this, sign out unknown devices and change your Vault PIN.",
  });
  void maybeSendExportAlert({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    format: "encrypted .ssevault",
    count: serialized.length,
  });

  return new NextResponse(JSON.stringify(envelope, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="sse-vault-encrypted-${stamp}.ssevault"`,
      "Cache-Control": "no-store",
    },
  });
}
