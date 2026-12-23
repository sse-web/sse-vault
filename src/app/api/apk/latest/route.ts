import { NextResponse } from "next/server";
import {
  fetchLatestApkRelease,
  fetchLatestSignedManifest,
} from "@/lib/apk-release";
import {
  resolveAndroidUpdatePlan,
  type AndroidUpdatePlan,
} from "@/lib/update-manifest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const release = await fetchLatestApkRelease();
  const manifest = release.available ? await fetchLatestSignedManifest(release) : null;

  const currentVersion = (searchParams.get("currentVersion") || "").trim();
  let updatePlan: AndroidUpdatePlan | null = null;

  if (currentVersion && manifest) {
    const rawVc = searchParams.get("currentVersionCode");
    const rawSdk = searchParams.get("androidSdk");
    const rawAlgs = searchParams.get("supportedAlgorithms");
    const plan = resolveAndroidUpdatePlan(manifest, {
      currentVersion,
      currentVersionCode: rawVc ? Number(rawVc) : null,
      baseApkSha256: searchParams.get("baseApkSha256") || null,
      signingCertSha256: searchParams.get("signingCertSha256") || null,
      packageId: searchParams.get("packageId") || null,
      androidSdk: rawSdk ? Number(rawSdk) : null,
      supportedAlgorithms: rawAlgs
        ? rawAlgs.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined,
    });

    // If the repository is private-proxied, map download URLs to the backend proxy routes
    // without mutating the signed `manifest` object itself.
    if (release.isPrivateProxied) {
      if (release.apkUrl) plan.fullApkUrl = release.apkUrl;
      if (plan.patch) {
        const patchAsset = release.patchAssets.find(
          (p) => p.name === plan.patch?.patchFilename
        );
        if (patchAsset?.url) {
          plan.patch = { ...plan.patch, patchUrl: patchAsset.url };
        }
      }
    }
    updatePlan = plan;
  }

  return NextResponse.json(
    {
      release,
      manifest,
      updatePlan,
      availability: {
        status: release.available ? "active" : "unavailable",
        rollbackNote:
          "Android prevents silent APK downgrades; rollbacks are delivered via a newer release version or OTA rollback.",
      },
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "CDN-Cache-Control": "no-store",
        "Vercel-CDN-Cache-Control": "no-store",
      },
    }
  );
}
