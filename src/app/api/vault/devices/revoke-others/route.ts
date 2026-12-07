import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { revokeOtherSessions } from "@/lib/session-registry";
import { logVaultActivity } from "@/lib/activity";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { notify } from "@/lib/notifications";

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
  const limited = await rateLimitResponse(RATE_RULES.deviceRevoke, ctx.userId);
  if (limited) return limited;

  try {
    const { revokedCount } = await revokeOtherSessions(ctx.userId, ctx.sessionId);
    await logVaultActivity(
      ctx.userId,
      "sessions_revoked_all",
      `Signed out ${revokedCount} other device session(s)`
    );
    if (revokedCount > 0) {
      void notify({
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        type: "sessions_revoked_all",
        dedupeKey: `sessions_revoked_all:${ctx.sessionId}:${Math.floor(Date.now() / 600_000)}`,
        title: "All other devices were signed out",
        body: `${revokedCount} other device${revokedCount === 1 ? " was" : "s were"} signed out of SSE Vault.`,
      });
    }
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
