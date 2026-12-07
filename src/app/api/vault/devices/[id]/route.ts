import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { isValidPublicSessionId, revokeSession } from "@/lib/session-registry";
import { logVaultActivity } from "@/lib/activity";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * DELETE /api/vault/devices/:id
 * Revokes ONE of the caller's other sessions. The registry lookup filters on
 * both the authenticated userId and the id, so a user can never revoke (or even
 * probe for) another user's session: unknown and foreign ids both return 404.
 * The current session cannot be revoked here (use sign-out), which also means
 * a client can never lock itself out by accident.
 */
export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.deviceRevoke, ctx.userId);
  if (limited) return limited;

  const { id } = await context.params;
  if (!isValidPublicSessionId(id)) {
    return NextResponse.json(
      { error: "Invalid device id.", code: "INVALID_ID" },
      { status: 400, headers: NO_CACHE }
    );
  }
  if (id === ctx.sessionId) {
    return NextResponse.json(
      {
        error: "This is the device you are using right now. Use Sign out to end this session.",
        code: "CURRENT_SESSION",
      },
      { status: 400, headers: NO_CACHE }
    );
  }

  try {
    const result = await revokeSession(ctx.userId, id, "user");
    if (result === "not_found") {
      return NextResponse.json(
        { error: "Device session not found.", code: "NOT_FOUND" },
        { status: 404, headers: NO_CACHE }
      );
    }
    if (result === "revoked") {
      await logVaultActivity(ctx.userId, "session_revoked", "Revoked another device session");
      void notify({
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        type: "session_revoked",
        dedupeKey: `session_revoked:${id}`,
        title: "A device was signed out",
        body: "One of your devices was signed out of SSE Vault from another device you are signed in on.",
      });
    }
    return NextResponse.json(
      { ok: true, alreadyRevoked: result === "already_revoked" },
      { headers: NO_CACHE }
    );
  } catch (err) {
    console.error("DELETE /api/vault/devices/[id] failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not revoke that session right now. Please try again." },
      { status: 503, headers: NO_CACHE }
    );
  }
}
