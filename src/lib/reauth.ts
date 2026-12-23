/**
 * Short-lived "recent re-authentication" proof for sensitive actions
 * (removing a passkey, ...).
 *
 * A reauth token is minted by POST /api/vault/reauth after the user re-enters
 * their Vault PIN (sharing the PIN's persistent wrong-attempt lockout). It is
 * an HMAC-signed blob bound to the user AND the exact session that earned it,
 * valid for 5 minutes, and carries no secrets. It is sent back in the
 * `x-vault-reauth` header.
 */

import crypto from "crypto";

export const REAUTH_HEADER = "x-vault-reauth";
export const REAUTH_TTL_MS = 5 * 60 * 1000;

function secret(): string {
  return (
    process.env.SESSION_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    process.env.VAULT_ENCRYPTION_SECRET ||
    "dev-vault-pin-signing-fallback"
  ).trim();
}

function sign(payload: string): string {
  return crypto
    .createHmac("sha256", `reauth:${secret()}`)
    .update(payload)
    .digest("base64url");
}

export function mintReauthToken(
  p: { userId: string; sessionId: string },
  now = Date.now()
): { token: string; expiresAt: number } {
  const expiresAt = now + REAUTH_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ uid: p.userId, sid: p.sessionId, exp: expiresAt, use: "sensitive" }),
    "utf8"
  ).toString("base64url");
  return { token: `${payload}.${sign(payload)}`, expiresAt };
}

export function verifyReauthToken(
  token: string | null | undefined,
  p: { userId: string; sessionId: string },
  now = Date.now()
): boolean {
  try {
    if (!token) return false;
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return false;
    const expected = Buffer.from(sign(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      uid?: string;
      sid?: string;
      exp?: number;
      use?: string;
    };
    return (
      data.use === "sensitive" &&
      data.uid === p.userId &&
      data.sid === p.sessionId &&
      typeof data.exp === "number" &&
      data.exp > now
    );
  } catch {
    return false;
  }
}

export function reauthRequiredResponseBody() {
  return {
    error: "Confirm your Vault PIN to continue.",
    code: "REAUTH_REQUIRED",
    reauthRequired: true,
  };
}
