/** Pure security rules for the Electron shell (so they can be tested without Electron). */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The vault server must be HTTPS. Plain http is only accepted for local development against a loopback host. */
export function isAllowedApiBase(raw: string, allowInsecureLocal = false): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return allowInsecureLocal && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

/** Normalises a base URL (no trailing slash, no path/query). Throws if not acceptable. */
export function normalizeApiBase(raw: string, allowInsecureLocal = false): string {
  if (!isAllowedApiBase(raw, allowInsecureLocal)) throw new Error("Vault server URL must use https://");
  const u = new URL(raw);
  return `${u.protocol}//${u.host}`;
}

/** Hosts the app may open in the user's browser, besides the vault server itself. */
export const EXTERNAL_HOST_ALLOWLIST = ["github.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com", "release-assets.githubusercontent.com"];

/** Only https URLs on the allowlist (plus the vault server host) may be handed to the OS browser. */
export function isSafeExternalUrl(raw: string, apiBase: string, extraHosts: readonly string[] = []): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const apiHost = new URL(apiBase).hostname;
    const hosts = [...EXTERNAL_HOST_ALLOWLIST, ...extraHosts, apiHost];
    return hosts.includes(u.hostname);
  } catch {
    return false;
  }
}

/** Entry URLs ("open website") can be any http(s) site the user saved, but never other schemes (file:, javascript:, ...). */
export function isSafeEntryUrl(raw: string): boolean {
  try {
    const u = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function normalizeEntryUrl(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const withScheme = t.includes("://") ? t : `https://${t}`;
  return isSafeEntryUrl(withScheme) ? new URL(withScheme).toString() : null;
}

/** The renderer may only ever navigate within the packaged app. Anything else is blocked. */
export function isAllowedNavigation(targetUrl: string, appFileUrlPrefix: string, devServerUrl?: string | null): boolean {
  if (targetUrl.startsWith(appFileUrlPrefix)) return true;
  if (devServerUrl) {
    try {
      return new URL(targetUrl).origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Content-Security-Policy for the renderer: no remote code, no inline script, no network except via the main process.
 * 'unsafe-inline' is allowed for styles only (React style attributes).
 */
export function contentSecurityPolicy(devServerOrigin?: string | null): string {
  const devOrigin = Boolean(devServerOrigin);
  const dev = devServerOrigin ? ` ${devServerOrigin} ws://${new URL(devServerOrigin).host}` : "";
  return [
    "default-src 'none'",
    `script-src 'self'${devOrigin ? ` 'unsafe-inline'${dev}` : ""}`, // inline only for the Vite dev preamble, never in a packaged build
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'none'${dev}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/** Device label sent to the server at sign-in. Untrusted display text on the server too, but keep it clean here. */
export function deviceLabel(hostname: string, platform: string): string {
  const clean = hostname
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\.(local|lan|home|localdomain)$/i, "")
    .trim()
    .slice(0, 40);
  const name = platform === "win32" ? "Windows" : platform === "darwin" ? "Mac" : platform === "linux" ? "Linux" : "Desktop";
  return clean ? `${clean} (${name})` : `${name} PC`;
}

export function platformId(nodePlatform: string): "windows" | "macos" | "linux" | "unknown" {
  return nodePlatform === "win32" ? "windows" : nodePlatform === "darwin" ? "macos" : nodePlatform === "linux" ? "linux" : "unknown";
}
