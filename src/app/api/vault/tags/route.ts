import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { listTags } from "@/lib/folders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/vault/tags: the caller's tags with counts. */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  try {
    return NextResponse.json({ ok: true, tags: await listTags(guard.session.userId) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load tags." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
