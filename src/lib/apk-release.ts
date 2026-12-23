import type { SignedReleaseManifest } from "./update-manifest";

export interface ReleaseAssetSummary {
  id: number | null;
  name: string;
  url: string | null;
  sizeBytes: number | null;
  kind: "apk" | "aab" | "patch" | "manifest";
}

export interface ApkReleaseInfo {
  available: boolean;
  repo: string;
  isPrivateProxied: boolean;
  version: string | null;
  tagName: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  releaseUrl: string;
  releasesListUrl: string;
  apkUrl: string | null;
  apkAssetId: number | null;
  apkName: string | null;
  apkSizeBytes: number | null;
  aabUrl: string | null;
  aabAssetId: number | null;
  aabName: string | null;
  aabSizeBytes: number | null;
  manifestAssetId: number | null;
  manifestUrl: string | null;
  patchAssets: ReleaseAssetSummary[];
  downloadCount: number;
  changelog: string | null;
}

type GitHubAsset = {
  id?: number;
  name?: string;
  browser_download_url?: string;
  size?: number;
  download_count?: number;
};

type GitHubReleaseResponse = {
  tag_name?: string;
  name?: string;
  html_url?: string;
  published_at?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubAsset[];
};

export const DEFAULT_APK_REPO = (
  process.env.NEXT_PUBLIC_APK_GITHUB_REPO || "sse-web/sse-vault"
).trim();

const CDN_BASE = (process.env.APK_CDN_BASE_URL || "").trim().replace(/\/+$/, "");

export function getGitHubAuthHeaders(): Record<string, string> {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "SSE-Vault-Web",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function formatApkSize(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

function resolveAssetDownloadUrl(
  asset: GitHubAsset | null,
  tagName: string | null,
  kind: "apk" | "aab" | "patch",
  hasToken: boolean
): string | null {
  if (!asset?.name) return null;
  if (CDN_BASE && tagName) {
    return `${CDN_BASE}/${encodeURIComponent(tagName)}/${encodeURIComponent(asset.name)}`;
  }
  if (hasToken && asset.id) {
    const kindParam = kind === "apk" ? "" : `&kind=${kind}`;
    return `/api/apk/download?assetId=${asset.id}&name=${encodeURIComponent(asset.name)}${kindParam}`;
  }
  return asset.browser_download_url || null;
}

function mapRelease(
  repo: string,
  release: GitHubReleaseResponse | null,
  hasToken: boolean
): ApkReleaseInfo {
  const releasesListUrl = `https://github.com/${repo}/releases`;
  if (!release) {
    return {
      available: false,
      repo,
      isPrivateProxied: hasToken,
      version: null,
      tagName: null,
      releaseName: null,
      publishedAt: null,
      releaseUrl: releasesListUrl,
      releasesListUrl,
      apkUrl: null,
      apkAssetId: null,
      apkName: null,
      apkSizeBytes: null,
      aabUrl: null,
      aabAssetId: null,
      aabName: null,
      aabSizeBytes: null,
      manifestAssetId: null,
      manifestUrl: null,
      patchAssets: [],
      downloadCount: 0,
      changelog: null,
    };
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const apkAsset =
    assets.find((a) => (a.name || "").toLowerCase().endsWith(".apk")) || null;
  const aabAsset =
    assets.find((a) => (a.name || "").toLowerCase().endsWith(".aab")) || null;
  const manifestAsset =
    assets.find((a) => (a.name || "").toLowerCase() === "release-manifest.json") || null;
  const tagName = (release.tag_name || "").trim() || null;
  const version = tagName ? tagName.replace(/^v/i, "") : null;

  const apkUrl = resolveAssetDownloadUrl(apkAsset, tagName, "apk", hasToken);
  const aabUrl = resolveAssetDownloadUrl(aabAsset, tagName, "aab", hasToken);

  const patchAssets: ReleaseAssetSummary[] = assets
    .filter((a) => (a.name || "").toLowerCase().endsWith(".ssediff"))
    .map((a) => ({
      id: typeof a.id === "number" ? a.id : null,
      name: a.name || "",
      url: resolveAssetDownloadUrl(a, tagName, "patch", hasToken),
      sizeBytes: typeof a.size === "number" ? a.size : null,
      kind: "patch" as const,
    }));

  return {
    available: Boolean(apkUrl || release.html_url),
    repo,
    isPrivateProxied: hasToken,
    version,
    tagName,
    releaseName: (release.name || "").trim() || tagName,
    publishedAt: release.published_at || null,
    releaseUrl: release.html_url || releasesListUrl,
    releasesListUrl,
    apkUrl,
    apkAssetId: typeof apkAsset?.id === "number" ? apkAsset.id : null,
    apkName: apkAsset?.name || null,
    apkSizeBytes: typeof apkAsset?.size === "number" ? apkAsset.size : null,
    aabUrl,
    aabAssetId: typeof aabAsset?.id === "number" ? aabAsset.id : null,
    aabName: aabAsset?.name || null,
    aabSizeBytes: typeof aabAsset?.size === "number" ? aabAsset.size : null,
    manifestAssetId: typeof manifestAsset?.id === "number" ? manifestAsset.id : null,
    manifestUrl: manifestAsset?.browser_download_url || null,
    patchAssets,
    downloadCount:
      typeof apkAsset?.download_count === "number" ? apkAsset.download_count : 0,
    changelog: (release.body || "").trim() || null,
  };
}

export function isDesktopTag(tag: string | undefined | null): boolean {
  return (tag || "").startsWith("desktop-v");
}

export function isOtaOrStateTag(tag: string | undefined | null): boolean {
  const t = tag || "";
  return t.startsWith("ota-v") || t === "ota-state";
}

export async function fetchLatestApkRelease(): Promise<ApkReleaseInfo> {
  const repo = DEFAULT_APK_REPO;
  const hasToken = Boolean((process.env.GITHUB_TOKEN || "").trim());
  const headers = getGitHubAuthHeaders();

  try {
    const latestRes = await fetch(
      `https://api.github.com/repos/${repo}/releases/latest`,
      { headers, cache: "no-store" }
    );
    if (latestRes.ok) {
      const json = (await latestRes.json()) as GitHubReleaseResponse;
      // Desktop and OTA prerelease tags live in the same repo: never offer them as the Android native release.
      if (!isDesktopTag(json.tag_name) && !isOtaOrStateTag(json.tag_name)) {
        return mapRelease(repo, json, hasToken);
      }
    }

    const listRes = await fetch(
      `https://api.github.com/repos/${repo}/releases?per_page=20`,
      { headers, cache: "no-store" }
    );
    if (listRes.ok) {
      const list = (await listRes.json()) as GitHubReleaseResponse[];
      const firstValid = Array.isArray(list)
        ? list.find(
            (r) =>
              !r.draft &&
              !r.prerelease &&
              !isDesktopTag(r.tag_name) &&
              !isOtaOrStateTag(r.tag_name)
          ) || null
        : null;
      return mapRelease(repo, firstValid, hasToken);
    }
  } catch {
    /* fallback */
  }

  return mapRelease(repo, null, hasToken);
}

/**
 * Fetch the raw `release-manifest.json` attached to the latest Android native release
 * without mutating it (preserving the Ed25519 signature bytes verbatim).
 */
export async function fetchLatestSignedManifest(
  releaseInput?: ApkReleaseInfo
): Promise<SignedReleaseManifest | null> {
  const release = releaseInput || (await fetchLatestApkRelease());
  if (!release.available) return null;

  const hasToken = Boolean((process.env.GITHUB_TOKEN || "").trim());
  const headers = getGitHubAuthHeaders();

  try {
    if (hasToken && release.manifestAssetId) {
      const res = await fetch(
        `https://api.github.com/repos/${release.repo}/releases/assets/${release.manifestAssetId}`,
        {
          headers: { ...headers, Accept: "application/octet-stream" },
          redirect: "follow",
          cache: "no-store",
        }
      );
      if (res.ok) return (await res.json()) as SignedReleaseManifest;
    } else if (release.manifestUrl) {
      const res = await fetch(release.manifestUrl, {
        headers: { "User-Agent": "SSE-Vault-Web" },
        redirect: "follow",
        cache: "no-store",
      });
      if (res.ok) return (await res.json()) as SignedReleaseManifest;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Resolve a safe, allow-listed asset belonging to the latest published release.
 */
export function selectLatestReleaseAsset(
  latest: ApkReleaseInfo,
  kind: "apk" | "aab" | "patch",
  requestedAssetId: number,
  requestedName?: string
): { assetId: number | null; name: string; directUrl: string | null; contentType: string } | null {
  if (kind === "patch") {
    const match =
      latest.patchAssets.find(
        (p) =>
          (requestedAssetId > 0 && p.id === requestedAssetId) ||
          (requestedName && p.name === requestedName)
      ) || latest.patchAssets[0];
    if (!match) return null;
    return {
      assetId: match.id,
      name: match.name,
      directUrl: match.url,
      contentType: "application/octet-stream",
    };
  }
  if (kind === "aab") {
    if (!latest.aabName && !latest.aabUrl) return null;
    return {
      assetId: latest.aabAssetId,
      name: latest.aabName || "SSE-Vault.aab",
      directUrl: latest.aabUrl,
      contentType: "application/octet-stream",
    };
  }
  if (!latest.apkName && !latest.apkUrl) return null;
  return {
    assetId: latest.apkAssetId,
    name: latest.apkName || "SSE-Vault.apk",
    directUrl: latest.apkUrl,
    contentType: "application/vnd.android.package-archive",
  };
}
