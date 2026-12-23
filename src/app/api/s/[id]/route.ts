import { NextResponse } from "next/server";
import { getPublicMeta, isValidShareId } from "@/lib/share-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

/**
 * GET /api/s/{id}: PUBLIC status of a share link (no login). Reveals only
 * whether it is open, whether a passcode is needed and when it expires. It never
 * returns ciphertext and never consumes a view, so link-preview bots and
 * prefetchers cannot use up a one-time link.
 */
export async function GET(_req: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!isValidShareId(id)) {
    return NextResponse.json({ available: false }, { status: 404, headers: HEADERS });
  }
  try {
    const meta = await getPublicMeta(id);
    return NextResponse.json(meta, { status: meta.available ? 200 : 404, headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Temporarily unavailable." }, { status: 503, headers: HEADERS });
  }
}
