import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { revokeShare } from "@/lib/share-service";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_CACHE = { "Cache-Control": "no-store" };

/** DELETE /api/vault/shares/{id}: revoke immediately. Owner only; foreign ids look like unknown ids. */
export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const limited = await rateLimitResponse(RATE_RULES.shareManage, guard.session.userId);
  if (limited) return limited;
  const { id } = await context.params;
  const r = await revokeShare(guard.session.userId, id, {
    ip: req.headers.get("x-forwarded-for"),
    userAgent: req.headers.get("user-agent"),
  });
  if (r === "not_found") {
    return NextResponse.json({ error: "Share link not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }
  if (r === "revoked") await logVaultActivity(guard.session.userId, "share_revoked", "Revoked a share link");
  return NextResponse.json({ ok: true, alreadyRevoked: r === "already" }, { headers: NO_CACHE });
}
