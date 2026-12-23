import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { SESSION_MAX_AGE_MS, listSessions } from "@/lib/session-registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * GET /api/vault/devices
 * Lists the signed-in user's own registered sessions (web, native app).
 * Scoped strictly by the authenticated user id; there is no user id parameter.
 */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  try {
    const sessions = await listSessions(ctx.userId, ctx.sessionId);
    return NextResponse.json(
      {
        ok: true,
        currentSessionId: ctx.sessionId,
        sessionLifetimeDays: Math.round(SESSION_MAX_AGE_MS / 86_400_000),
        sessions,
      },
      { headers: NO_CACHE }
    );
  } catch (err) {
    console.error("GET /api/vault/devices failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not load your devices right now. Please try again." },
      { status: 503, headers: NO_CACHE }
    );
  }
}
