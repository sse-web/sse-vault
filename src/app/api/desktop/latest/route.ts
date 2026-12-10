import { NextResponse } from "next/server";
import { fetchLatestDesktopRelease } from "@/lib/desktop-release";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Public, unauthenticated: only release metadata that is already public on GitHub. */
export async function GET() {
  const release = await fetchLatestDesktopRelease();
  return NextResponse.json(
    { release },
    { status: 200, headers: { "Cache-Control": "no-store, no-cache, must-revalidate", "CDN-Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" } }
  );
}
