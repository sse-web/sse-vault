import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import {
  isValidPasskeyPublicId,
  passkeyPublicId,
  toPasskeyDTO,
  type StoredWebAuthnCredential,
} from "@/lib/webauthn";
import { REAUTH_HEADER, reauthRequiredResponseBody, verifyReauthToken } from "@/lib/reauth";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

async function load(userId: string) {
  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: userId });
  const creds: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];
  return { vaultPinConfigs, creds };
}

const renameSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, "Give the passkey a name.")
    .max(60)
    // eslint-disable-next-line no-control-regex
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "Name contains invalid characters."),
});

/** PATCH /api/vault/passkeys/{id} { label }: rename (no re-auth: cosmetic only). */
export async function PATCH(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.passkeyManage, ctx.userId);
  if (limited) return limited;

  const { id } = await context.params;
  if (!isValidPasskeyPublicId(id)) {
    return NextResponse.json({ error: "Invalid passkey id.", code: "INVALID_ID" }, { status: 400, headers: NO_CACHE });
  }
  const parsed = renameSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid name.", code: "INVALID_INPUT" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const { vaultPinConfigs, creds } = await load(ctx.userId);
  const target = creds.find((c) => passkeyPublicId(c.credentialId) === id);
  if (!target) {
    return NextResponse.json({ error: "Passkey not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }
  const next = creds.map((c) => (c === target ? { ...c, label: parsed.data.label } : c));
  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { webauthnCredentials: next, updatedAt: new Date() } }
  );
  await logVaultActivity(ctx.userId, "passkey_renamed", "Renamed a passkey");
  return NextResponse.json(
    { ok: true, passkey: toPasskeyDTO({ ...target, label: parsed.data.label }) },
    { headers: NO_CACHE }
  );
}

/**
 * DELETE /api/vault/passkeys/{id}
 * Requires a fresh re-authentication token (header `x-vault-reauth`, obtained
 * from POST /api/vault/reauth). Ownership comes from the session; ids of other
 * users' passkeys simply do not exist in the caller's list (404).
 */
export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.passkeyManage, ctx.userId);
  if (limited) return limited;

  const { id } = await context.params;
  if (!isValidPasskeyPublicId(id)) {
    return NextResponse.json({ error: "Invalid passkey id.", code: "INVALID_ID" }, { status: 400, headers: NO_CACHE });
  }
  if (!verifyReauthToken(req.headers.get(REAUTH_HEADER), { userId: ctx.userId, sessionId: ctx.sessionId })) {
    return NextResponse.json(reauthRequiredResponseBody(), { status: 403, headers: NO_CACHE });
  }

  const { vaultPinConfigs, creds } = await load(ctx.userId);
  const target = creds.find((c) => passkeyPublicId(c.credentialId) === id);
  if (!target) {
    return NextResponse.json({ error: "Passkey not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }
  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { webauthnCredentials: creds.filter((c) => c !== target), updatedAt: new Date() } }
  );
  await logVaultActivity(ctx.userId, "passkey_removed", `Removed passkey "${target.label.slice(0, 40)}" (re-authenticated)`);
  void notify({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    type: "passkey_removed",
    dedupeKey: `passkey_removed:${id}`,
    title: "A passkey was removed",
    body: `The passkey "${target.label.replace(/["\n\r]/g, " ").slice(0, 40)}" can no longer be used to unlock your vault.`,
  });
  return NextResponse.json({ ok: true, remaining: creds.length - 1 }, { headers: NO_CACHE });
}
