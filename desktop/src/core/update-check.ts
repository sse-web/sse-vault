import type { UpdateInfo } from "./types";
import { isSafeExternalUrl } from "./security-policy";

export interface ReleaseAsset {
  platform: "win" | "mac" | "linux";
  arch: "x64" | "arm64" | "universal" | "unknown";
  name: string;
  url: string;
  sizeBytes: number | null;
}
export interface DesktopRelease {
  available: boolean;
  version: string | null;
  releaseUrl: string;
  changelog: string | null;
  assets: ReleaseAsset[];
}

const parts = (v: string) =>
  v.replace(/^v/i, "").split(/[-+]/)[0].split(".").map((n) => parseInt(n, 10) || 0);

export function isNewerVersion(candidate: string, current: string): boolean {
  const x = parts(candidate);
  const y = parts(current);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

export function pickAsset(assets: ReleaseAsset[], nodePlatform: string, nodeArch: string): ReleaseAsset | null {
  const platform = nodePlatform === "win32" ? "win" : nodePlatform === "darwin" ? "mac" : nodePlatform === "linux" ? "linux" : null;
  if (!platform) return null;
  const arch = nodeArch === "arm64" ? "arm64" : "x64";
  const candidates = assets.filter((a) => a.platform === platform);
  const rank = (a: ReleaseAsset) => {
    let r = a.arch === arch ? 0 : a.arch === "universal" ? 1 : a.arch === "unknown" ? 2 : 9;
    if (platform === "linux") r += /appimage$/i.test(a.name) ? 0 : /\.deb$/i.test(a.name) ? 0.2 : 0.4;
    if (platform === "win") r += /\.exe$/i.test(a.name) ? 0 : 0.2;
    if (platform === "mac") r += /\.dmg$/i.test(a.name) ? 0 : 0.2;
    return r;
  };
  const best = candidates.filter((a) => rank(a) < 9).sort((a, b) => rank(a) - rank(b))[0];
  return best ?? null;
}

/**
 * Asks the vault server (GET /api/desktop/latest) whether a newer desktop version exists.
 * The app NEVER downloads or runs installers itself: it only tells the user and opens the release page / download in
 * their browser, where the OS and the browser apply their own download protections. URLs are re-validated here.
 */
export async function checkForUpdate(p: {
  fetchImpl?: typeof fetch;
  apiBase: string;
  currentVersion: string;
  platform: string;
  arch: string;
  timeoutMs?: number;
}): Promise<UpdateInfo | null> {
  const f = p.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), p.timeoutMs ?? 8000);
  try {
    const res = await f(`${p.apiBase}/api/desktop/latest`, { headers: { Accept: "application/json" }, redirect: "manual", signal: ctrl.signal });
    if (!res.ok) return null;
    const json = (await res.json()) as { release?: DesktopRelease };
    const rel = json?.release;
    if (!rel || !rel.available || !rel.version || !isNewerVersion(rel.version, p.currentVersion)) return null;
    if (!isSafeExternalUrl(rel.releaseUrl, p.apiBase)) return null;
    const asset = pickAsset(Array.isArray(rel.assets) ? rel.assets : [], p.platform, p.arch);
    return {
      version: rel.version,
      releaseUrl: rel.releaseUrl,
      downloadUrl: asset && isSafeExternalUrl(asset.url, p.apiBase) ? asset.url : null,
      sizeBytes: asset?.sizeBytes ?? null,
      notes: rel.changelog ? rel.changelog.slice(0, 1500) : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
