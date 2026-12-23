import { NextResponse } from "next/server";
import {
  fetchLatestApkRelease,
  fetchLatestSignedManifest,
} from "@/lib/apk-release";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const release = await fetchLatestApkRelease();
  if (!release.available) {
    return NextResponse.json(
      { error: "No published Android release is currently available." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  const manifest = await fetchLatestSignedManifest(release);
  if (!manifest) {
    return NextResponse.json(
      { error: "Signed update manifest is not available for the latest release." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  return NextResponse.json(manifest, {
    status: 200,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      "Vercel-CDN-Cache-Control": "no-store",
      "X-SSE-Release-Tag": release.tagName || "",
      "X-SSE-Manifest-Signed": manifest.signature ? "true" : "false",
    },
  });
}
