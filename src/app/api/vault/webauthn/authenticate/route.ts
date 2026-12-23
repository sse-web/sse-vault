import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { getVaultSession } from "@/lib/session";
import { enforceVaultEndpointScope } from "@/lib/scope-enforcement";
import { getVaultCollections } from "@/lib/mongodb";
import { applyPinUnlockCookie, sanitizeAutoLockMinutes } from "@/lib/vault-pin";
import {
  WEBAUTHN_CHALLENGE_COOKIE,
  createWebAuthnChallenge,
  getExpectedOriginFromRequest,
  getRpIdFromRequest,
  readSignCount,
  signCountRegressed,
  verifyWebAuthnAssertion,
  type StoredWebAuthnCredential,
} from "@/lib/webauthn";
import { notify } from "@/lib/notifications";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  decryptCookiePayload,
  encryptCookiePayload,
  getCookieSecurityOptions,
} from "@/lib/auth";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
  const ctx = await getVaultSession();
  if (!ctx) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_CACHE });
  }
  const scopeGuard = await enforceVaultEndpointScope(req, ctx);
  if (!scopeGuard.ok) return scopeGuard.response;

  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const creds: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];

  if (creds.length === 0) {
    return NextResponse.json({ available: false, allowCredentialIds: [] }, { headers: NO_CACHE });
  }

  const challenge = createWebAuthnChallenge();
  const rpId = getRpIdFromRequest(req);
  const res = NextResponse.json(
    {
      available: true,
      challenge,
      rpId,
      allowCredentialIds: creds.map((c) => c.credentialId),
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

const assertSchema = z.object({
  credentialId: z.string().min(8),
  clientDataJSON: z.string().min(10),
  authenticatorData: z.string().min(10),
  signature: z.string().min(10),
});

export async function POST(req: Request) {
  const ctx = await getVaultSession();
  if (!ctx) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_CACHE });
  }
  const scopeGuard = await enforceVaultEndpointScope(req, ctx);
  if (!scopeGuard.ok) return scopeGuard.response;

  const jar = await cookies();
  const rawCh = jar.get(WEBAUTHN_CHALLENGE_COOKIE)?.value;
  const saved = rawCh
    ? decryptCookiePayload<{ challenge: string; userId: string; at: number }>(rawCh)
    : null;
  if (!saved || saved.userId !== ctx.userId || Date.now() - saved.at > 300_000) {
    return NextResponse.json(
      { error: "Biometric challenge expired. Try again.", code: "CHALLENGE_EXPIRED" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = assertSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid biometric assertion.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }

  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const creds: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];
  const match = creds.find((c) => c.credentialId === parsed.data.credentialId);

  if (!match || !doc) {
    return NextResponse.json(
      { error: "This passkey is not registered (it may have been removed). Use your PIN instead.", code: "UNKNOWN_CREDENTIAL" },
      { status: 401, headers: NO_CACHE }
    );
  }

  const valid = verifyWebAuthnAssertion({
    credential: match,
    expectedChallenge: saved.challenge,
    expectedOrigin: getExpectedOriginFromRequest(req),
    expectedRpId: getRpIdFromRequest(req),
    clientDataJSONBase64Url: parsed.data.clientDataJSON,
    authenticatorDataBase64Url: parsed.data.authenticatorData,
    signatureBase64Url: parsed.data.signature,
  });

  if (!valid) {
    // Soft brake on repeated failures (the PIN lockout is untouched).
    try {
      const r = await checkRateLimit({ scope: "passkey-auth-fail", limit: 10, windowMs: 10 * 60 * 1000 }, ctx.userId);
      if (!r.allowed) {
        return NextResponse.json(
          { error: "Too many failed passkey attempts. Use your PIN or wait a few minutes.", code: "RATE_LIMITED", retryAfterSec: r.retryAfterSec },
          { status: 429, headers: { ...NO_CACHE, "Retry-After": String(r.retryAfterSec) } }
        );
      }
    } catch {
      /* fail open */
    }
    return NextResponse.json(
      { error: "Biometric verification failed.", code: "INVALID_ASSERTION" },
      { status: 401, headers: NO_CACHE }
    );
  }

  // Cloned-authenticator check: the signature counter must keep increasing.
  const received = readSignCount(parsed.data.authenticatorData);
  const storedCount = Number(match.signCount || 0);
  if (received !== null && signCountRegressed(storedCount, received)) {
    await logVaultActivity(ctx.userId, "passkey_rejected", `Rejected passkey "${match.label.slice(0, 40)}" (signature counter did not increase)`);
    void notify({
      userId: ctx.userId,
      email: ctx.email,
      name: ctx.name,
      type: "suspicious_activity",
      dedupeKey: `passkey_counter:${match.credentialId.slice(0, 24)}:${Math.floor(Date.now() / 3_600_000)}`,
      title: "A passkey was rejected",
      body: "A passkey sign-in was refused because the authenticator's counter did not increase, which can mean the passkey was copied. Consider removing and re-adding it.",
    });
    return NextResponse.json(
      { error: "This passkey was rejected for safety. Use your PIN, then remove and re-add the passkey.", code: "COUNTER_REGRESSION" },
      { status: 401, headers: NO_CACHE }
    );
  }
  try {
    await vaultPinConfigs.updateOne(
      { ownerUserId: ctx.userId, "webauthnCredentials.credentialId": match.credentialId },
      {
        $set: {
          "webauthnCredentials.$.lastUsedAt": new Date().toISOString(),
          "webauthnCredentials.$.signCount": received ?? storedCount,
        },
        $inc: { "webauthnCredentials.$.useCount": 1 },
      }
    );
  } catch {
    /* metadata only */
  }

  const pinVersion = Number(doc.pinVersion || 1);
  const autoLockMinutes = sanitizeAutoLockMinutes(doc.autoLockMinutes ?? 30);

  await logVaultActivity(
    ctx.userId,
    "webauthn_unlock",
    `Unlocked vault with Biometrics / Passkey (${match.label})`
  );

  const res = NextResponse.json(
    {
      ok: true,
      pinStatus: {
        hasPin: true,
        unlocked: true,
        autoLockMinutes,
        failedAttempts: 0,
        lockedUntil: null,
        hasWebAuthn: true,
        webAuthnCount: creds.length,
      },
    },
    { headers: NO_CACHE }
  );
  res.cookies.delete(WEBAUTHN_CHALLENGE_COOKIE);
  applyPinUnlockCookie(res, { userId: ctx.userId, pinVersion, autoLockMinutes });
  return res;
}
