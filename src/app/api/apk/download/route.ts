import { NextResponse } from "next/server";
import {
  DEFAULT_APK_REPO,
  fetchLatestApkRelease,
  getGitHubAuthHeaders,
  selectLatestReleaseAsset,
} from "@/lib/apk-release";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The APK or differential patch is streamed through this function when the repo is private.
// Give the stream enough time to finish on slow mobile connections.
export const maxDuration = 60;

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const requestedAssetId = Number(searchParams.get("assetId") || "0");
  const rawKind = (searchParams.get("kind") || "apk").toLowerCase();
  const kind: "apk" | "aab" | "patch" =
    rawKind === "patch" ? "patch" : rawKind === "aab" ? "aab" : "apk";
  const rawName = (searchParams.get("name") || "").replace(
    /[^a-zA-Z0-9._-]/g,
    "-"
  );

  const latest = await fetchLatestApkRelease();
  const selected = selectLatestReleaseAsset(latest, kind, requestedAssetId, rawName || undefined);

  if (!selected) {
    if (kind === "apk") {
      return NextResponse.redirect(latest.releaseUrl);
    }
    return NextResponse.json(
      { error: `Requested ${kind} asset is not available on the latest release.` },
      { status: 404 }
    );
  }

  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) {
    if (selected.directUrl && /^https?:\/\//i.test(selected.directUrl)) {
      return NextResponse.redirect(selected.directUrl);
    }
    return NextResponse.redirect(latest.releaseUrl);
  }

  // Security: with a GitHub token configured this route proxies private release
  // assets. Only ever serve an allow-listed asset from the latest published release.
  if (!selected.assetId) {
    return NextResponse.redirect(latest.releaseUrl);
  }

  const ghRes = await fetch(
    `https://api.github.com/repos/${DEFAULT_APK_REPO}/releases/assets/${selected.assetId}`,
    {
      headers: {
        ...getGitHubAuthHeaders(),
        Accept: "application/octet-stream",
      },
      redirect: "follow",
      cache: "no-store",
    }
  );

  if (!ghRes.ok || !ghRes.body) {
    return NextResponse.json(
      { error: `Could not download ${kind} asset from GitHub.` },
      { status: 502 }
    );
  }

  const headers: Record<string, string> = {
    "Content-Type": selected.contentType,
    "Content-Disposition": `attachment; filename="${selected.name}"`,
    "Cache-Control": "no-store",
  };

  // Forward the real size so the app can show an accurate progress bar and
  // detect truncated downloads. Skip it if the body was re-encoded upstream.
  const len = ghRes.headers.get("content-length");
  if (len && !ghRes.headers.get("content-encoding")) {
    headers["Content-Length"] = len;
  }

  return new NextResponse(ghRes.body, { status: 200, headers });
}
