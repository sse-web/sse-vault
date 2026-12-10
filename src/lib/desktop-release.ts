/**
 * Latest SSE Vault DESKTOP release, read from the same GitHub repo as the Android APK feed.
 *
 * Desktop releases use tags `desktop-vX.Y.Z` so they never collide with mobile tags (`vX.Y.Z`).
 * Only public download URLs and the release page are returned: installers are never proxied through this server,
 * and the desktop app never auto-installs, it only tells the user and opens the release page.
 */
import { DEFAULT_APK_REPO, getGitHubAuthHeaders } from "@/lib/apk-release";

export const DESKTOP_TAG_PREFIX = "desktop-v";

export type DesktopPlatform = "win" | "mac" | "linux";

export interface DesktopAsset {
  platform: DesktopPlatform;
  arch: "x64" | "arm64" | "universal" | "unknown";
  name: string;
  url: string;
  sizeBytes: number | null;
}

export interface DesktopReleaseInfo {
  available: boolean;
  version: string | null;
  tagName: string | null;
  publishedAt: string | null;
  releaseUrl: string;
  changelog: string | null;
  assets: DesktopAsset[];
}

type GhAsset = { name?: string; browser_download_url?: string; size?: number };
type GhRelease = { tag_name?: string; html_url?: string; published_at?: string; body?: string; draft?: boolean; prerelease?: boolean; assets?: GhAsset[] };

export function classifyDesktopAsset(name: string): { platform: DesktopPlatform; arch: DesktopAsset["arch"] } | null {
  const n = name.toLowerCase();
  if (n.endsWith(".blockmap") || n.endsWith(".yml") || n.endsWith(".yaml") || n.endsWith(".sig") || n.endsWith(".txt")) return null;
  let platform: DesktopPlatform | null = null;
  if (/\.(exe|msi)$/.test(n)) platform = "win";
  else if (/\.(dmg|pkg)$/.test(n) || (n.endsWith(".zip") && /mac|darwin|osx/.test(n))) platform = "mac";
  else if (/\.(appimage|deb|rpm|snap)$/.test(n)) platform = "linux";
  if (!platform) return null;
  const arch: DesktopAsset["arch"] = /arm64|aarch64/.test(n) ? "arm64" : /universal/.test(n) ? "universal" : /x64|x86_64|amd64/.test(n) ? "x64" : "unknown";
  return { platform, arch };
}

export function mapDesktopRelease(repo: string, releases: GhRelease[]): DesktopReleaseInfo {
  const listUrl = `https://github.com/${repo}/releases`;
  const rel = releases.find((r) => !r.draft && !r.prerelease && (r.tag_name || "").startsWith(DESKTOP_TAG_PREFIX));
  if (!rel) {
    return { available: false, version: null, tagName: null, publishedAt: null, releaseUrl: listUrl, changelog: null, assets: [] };
  }
  const tag = (rel.tag_name || "").trim();
  const assets: DesktopAsset[] = [];
  for (const a of rel.assets || []) {
    const kind = classifyDesktopAsset(a.name || "");
    const url = a.browser_download_url || "";
    if (!kind || !url.startsWith("https://")) continue;
    assets.push({ ...kind, name: a.name || "", url, sizeBytes: typeof a.size === "number" ? a.size : null });
  }
  return {
    available: true,
    version: tag.slice(DESKTOP_TAG_PREFIX.length) || null,
    tagName: tag,
    publishedAt: rel.published_at || null,
    releaseUrl: rel.html_url || listUrl,
    changelog: (rel.body || "").trim().slice(0, 4000) || null,
    assets,
  };
}

export async function fetchLatestDesktopRelease(): Promise<DesktopReleaseInfo> {
  const repo = DEFAULT_APK_REPO;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers: getGitHubAuthHeaders(),
      cache: "no-store",
    });
    if (res.ok) {
      const list = (await res.json()) as GhRelease[];
      if (Array.isArray(list)) return mapDesktopRelease(repo, list);
    }
  } catch {
    /* fall through */
  }
  return mapDesktopRelease(repo, []);
}
