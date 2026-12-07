import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { revokeOtherSessions } from "@/lib/session-registry";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * POST /api/vault/devices/revoke-others
 * Signs out every other device. The caller's own session id comes from the
 * server-validated session (never from the request body) and is always
 * excluded, so this cannot end the session that issued the request.
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  try {
    const { revokedCount } = await revokeOtherSessions(ctx.userId, ctx.sessionId);
    await logVaultActivity(
      ctx.userId,
      "sessions_revoked_all",
      `Signed out ${revokedCount} other device session(s)`
    );
    return NextResponse.json(
      { ok: true, revokedCount, currentSessionId: ctx.sessionId },
      { headers: NO_CACHE }
    );
  } catch (err) {
    console.error("POST /api/vault/devices/revoke-others failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not sign out other devices right now. Please try again." },
      { status: 503, headers: NO_CACHE }
    );
  }
}
