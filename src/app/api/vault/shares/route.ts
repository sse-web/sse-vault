import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { listShares } from "@/lib/share-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/vault/shares: the caller's own share links (status, views, expiry; never keys or ciphertext). */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  try {
    return NextResponse.json(
      { ok: true, shares: await listShares(guard.session.userId) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json({ error: "Could not load share links." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
