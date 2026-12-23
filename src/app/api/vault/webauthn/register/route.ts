import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import {
  WEBAUTHN_CHALLENGE_COOKIE,
  createWebAuthnChallenge,
  getRpIdFromRequest,
  type StoredWebAuthnCredential,
} from "@/lib/webauthn";
import {
  decryptCookiePayload,
  encryptCookiePayload,
  getCookieSecurityOptions,
} from "@/lib/auth";
import { logVaultActivity } from "@/lib/activity";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { REAUTH_HEADER, reauthRequiredResponseBody, verifyReauthToken } from "@/lib/reauth";
import { notify } from "@/lib/notifications";
import { describeDevice } from "@/lib/device-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const challenge = createWebAuthnChallenge();
  const rpId = getRpIdFromRequest(req);

  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const existingCreds: StoredWebAuthnCredential[] = Array.isArray(
    doc?.webauthnCredentials
  )
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];

  const res = NextResponse.json(
    {
      challenge,
      rpId,
      rpName: "SSE Vault",
      user: {
        id: Buffer.from(ctx.userId, "utf8").toString("base64url"),
        name: ctx.email || ctx.userId,
        displayName: ctx.name || "SSE User",
      },
      excludeCredentialIds: existingCreds.map((c) => c.credentialId),
      credentials: existingCreds.map((c) => ({
        credentialId: c.credentialId,
        label: c.label,
        createdAt: c.createdAt,
      })),
    },
    { headers: NO_CACHE }
  );
  res.cookies.set(
    WEBAUTHN_CHALLENGE_COOKIE,
    encryptCookiePayload({ challenge, userId: ctx.userId, at: Date.now() }),
    getCookieSecurityOptions(300)
  );
  return res;
}

const registerSchema = z.object({
  credentialId: z.string().min(8).max(512),
  publicKeySpkiBase64: z.string().min(16).max(4096),
  algorithm: z.number().int(),
  label: z.string().trim().max(80).optional().default("This Device"),
  attachment: z.enum(["platform", "cross-platform"]).nullable().optional(),
  transports: z.array(z.string().regex(/^[a-z-]{2,16}$/)).max(6).optional().default([]),
});

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.passkeyManage, ctx.userId);
  if (limited) return limited;

  const jar = await cookies();
  const rawCh = jar.get(WEBAUTHN_CHALLENGE_COOKIE)?.value;
  const saved = rawCh
    ? decryptCookiePayload<{ challenge: string; userId: string; at: number }>(rawCh)
    : null;
  if (!saved || saved.userId !== ctx.userId || Date.now() - saved.at > 300_000) {
    return NextResponse.json(
      { error: "Biometric registration session expired. Try again.", code: "CHALLENGE_EXPIRED" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid passkey registration payload.", code: "INVALID_INPUT" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const prev: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];

  const nextCred: StoredWebAuthnCredential = {
    credentialId: parsed.data.credentialId,
    publicKeySpkiBase64: parsed.data.publicKeySpkiBase64,
    algorithm: parsed.data.algorithm,
    label: parsed.data.label || "This Device",
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    useCount: 0,
    signCount: 0,
    attachment: parsed.data.attachment ?? null,
    transports: parsed.data.transports,
    createdFrom: describeDevice({
      userAgent: req.headers.get("user-agent"),
      native: req.headers.get("x-sse-client") === "native",
    }).deviceName,
  };

  const merged = [
    ...prev.filter((c) => c.credentialId !== nextCred.credentialId),
    nextCred,
  ].slice(-8);

  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { webauthnCredentials: merged, updatedAt: new Date() } }
  );

  await logVaultActivity(
    ctx.userId,
    "webauthn_register",
    `Enabled Web Biometric / Passkey unlock (${nextCred.label})`
  );

  void notify({
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    type: "passkey_added",
    dedupeKey: `passkey_added:${nextCred.credentialId.slice(0, 40)}`,
    title: "A passkey was added",
    body: `A passkey ("${nextCred.label.replace(/["\n\r]/g, " ").slice(0, 40)}") was registered to unlock your vault from ${nextCred.createdFrom || "a device"}.`,
  });

  const res = NextResponse.json({ ok: true, count: merged.length }, { headers: NO_CACHE });
  res.cookies.delete(WEBAUTHN_CHALLENGE_COOKIE);
  return res;
}

/**
 * Legacy removal endpoint (kept for existing clients). Removing a passkey now
 * requires a fresh re-authentication token (see POST /api/vault/reauth).
 * Prefer DELETE /api/vault/passkeys/{id}.
 */
export async function DELETE(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.passkeyManage, ctx.userId);
  if (limited) return limited;

  if (!verifyReauthToken(req.headers.get(REAUTH_HEADER), { userId: ctx.userId, sessionId: ctx.sessionId })) {
    return NextResponse.json(reauthRequiredResponseBody(), { status: 403, headers: NO_CACHE });
  }

  const { searchParams } = new URL(req.url);
  const credId = searchParams.get("credentialId");
  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const prev: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];
  const next = credId ? prev.filter((c) => c.credentialId !== credId) : [];
  const removed = prev.length - next.length;

  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { webauthnCredentials: next, updatedAt: new Date() } }
  );

  if (removed > 0) {
    await logVaultActivity(ctx.userId, "passkey_removed", `Removed ${removed} passkey(s) (re-authenticated)`);
    void notify({
      userId: ctx.userId,
      email: ctx.email,
      name: ctx.name,
      type: "passkey_removed",
      dedupeKey: `passkey_removed:${credId ? credId.slice(0, 40) : "all"}:${Math.floor(Date.now() / 60_000)}`,
      title: removed > 1 ? "Passkeys were removed" : "A passkey was removed",
      body: `${removed} passkey(s) used to unlock your vault ${removed === 1 ? "was" : "were"} removed.`,
    });
  }

  return NextResponse.json({ ok: true, removed }, { headers: NO_CACHE });
}
