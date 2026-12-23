import { NextResponse } from "next/server";
import { SESSION_COOKIE, getSession } from "@/lib/auth";
import { clearPinUnlockCookie } from "@/lib/vault-pin";
import { revokeSession } from "@/lib/session-registry";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Signs out THIS device: revokes the server-side registry entry (so the token
 * is dead even if it was copied elsewhere) and clears the cookies. Works for
 * both the web cookie and the native Bearer token. Never fails the sign-out if
 * the registry is unreachable: local credentials are always cleared.
 */
export async function POST() {
  try {
    const session = await getSession();
    if (session) {
      await revokeSession(session.user.sub, session.sessionId, "logout");
      await logVaultActivity(session.user.sub, "sign_out", "Signed out of this device");
    }
  } catch (err) {
    console.error(
      "[Logout] Could not revoke server-side session:",
      err instanceof Error ? err.name : "unknown"
    );
  }

  const res = NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } }
  );
  res.cookies.delete(SESSION_COOKIE);
  clearPinUnlockCookie(res);
  return res;
}
