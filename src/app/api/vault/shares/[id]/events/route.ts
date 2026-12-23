import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { listShareEvents } from "@/lib/share-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/vault/shares/{id}/events: access audit log of one of the caller's shares. */
export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await context.params;
  const events = await listShareEvents(guard.session.userId, id);
  if (!events) {
    return NextResponse.json({ error: "Share link not found.", code: "NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json({ ok: true, events }, { headers: { "Cache-Control": "no-store" } });
}
