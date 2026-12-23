/**
 * Device / client metadata helpers for the server-side session registry.
 *
 * Everything here is pure (no I/O) so it can be unit-tested without Next.js or
 * MongoDB. All values that originate from the client (User-Agent, native app
 * hints) are treated as UNTRUSTED display labels only: they are stripped of
 * control characters, length-limited, and are never used for authorization.
 */

export type DeviceClient = "web" | "native" | "desktop";
export type DevicePlatform =
  | "android"
  | "ios"
  | "windows"
  | "macos"
  | "linux"
  | "chromeos"
  | "unknown";
export type DeviceType = "mobile" | "tablet" | "desktop" | "unknown";

export interface DeviceInfo {
  client: DeviceClient;
  platform: DevicePlatform;
  deviceType: DeviceType;
  /** Human readable, e.g. "Pixel 7" or "Chrome on Windows". */
  deviceName: string;
  /** Browser or app label, e.g. "Chrome 126" or "SSE Vault app 2.6.2". */
  browser: string | null;
  appVersion: string | null;
  /** Truncated user agent kept for support/debugging only. */
  userAgent: string | null;
}

export interface DeviceHints {
  /** Device name reported by the native app (untrusted). */
  deviceName?: string | null;
  platform?: string | null;
  appVersion?: string | null;
}

const PLATFORMS: ReadonlySet<string> = new Set([
  "android",
  "ios",
  "windows",
  "macos",
  "linux",
  "chromeos",
]);

/** Strip control chars / bidi overrides, collapse whitespace, limit length. */
export function sanitizeLabel(value: unknown, max = 60): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function sanitizeVersion(value: unknown): string | null {
  const s = sanitizeLabel(value, 24);
  return /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(s) ? s : null;
}

export function normalizePlatform(value: unknown): DevicePlatform {
  const s = sanitizeLabel(value, 20).toLowerCase();
  return PLATFORMS.has(s) ? (s as DevicePlatform) : "unknown";
}

function platformFromUa(ua: string): DevicePlatform {
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/CrOS/i.test(ua)) return "chromeos";
  if (/Windows NT/i.test(ua)) return "windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
  if (/Linux|X11/i.test(ua)) return "linux";
  return "unknown";
}

function deviceTypeFromUa(ua: string, platform: DevicePlatform): DeviceType {
  if (/iPad|Tablet/i.test(ua)) return "tablet";
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return "tablet";
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return "mobile";
  if (platform === "unknown") return "unknown";
  return "desktop";
}

function browserFromUa(ua: string): { name: string; version: string | null } {
  const rules: Array<[RegExp, string]> = [
    [/Edg(?:e|A|iOS)?\/([\d.]+)/, "Edge"],
    [/OPR\/([\d.]+)/, "Opera"],
    [/SamsungBrowser\/([\d.]+)/, "Samsung Internet"],
    [/(?:Firefox|FxiOS)\/([\d.]+)/, "Firefox"],
    [/(?:Chrome|CriOS)\/([\d.]+)/, "Chrome"],
    [/Version\/([\d.]+).*Safari\//, "Safari"],
  ];
  for (const [re, name] of rules) {
    const m = ua.match(re);
    if (m) return { name, version: m[1]?.split(".")[0] || null };
  }
  return { name: "Browser", version: null };
}

const PLATFORM_LABEL: Record<DevicePlatform, string> = {
  android: "Android",
  ios: "iOS",
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  chromeos: "ChromeOS",
  unknown: "Unknown OS",
};

export function platformLabel(p: DevicePlatform): string {
  return PLATFORM_LABEL[p];
}

/**
 * Build display metadata for a session.
 *
 * - Native app sign-ins complete inside the system browser, so the callback's
 *   User-Agent describes that browser, NOT the phone. The app therefore passes
 *   its own (untrusted) hints, which take priority for native sessions.
 */
export function describeDevice(input: {
  userAgent?: string | null;
  native?: boolean;
  desktop?: boolean;
  hints?: DeviceHints | null;
}): DeviceInfo {
  const ua = sanitizeLabel(input.userAgent || "", 400);
  const hints = input.hints || {};
  const client: DeviceClient = input.desktop
    ? "desktop"
    : input.native
      ? "native"
      : "web";

  if (client !== "web") {
    const hintedPlatform = normalizePlatform(hints.platform);
    const platform =
      hintedPlatform !== "unknown" ? hintedPlatform : platformFromUa(ua);
    const appVersion = sanitizeVersion(hints.appVersion);
    const appLabel =
      client === "desktop" ? "SSE Vault desktop" : "SSE Vault app";
    const hintedName = sanitizeLabel(hints.deviceName, 60);
    return {
      client,
      platform,
      deviceType:
        client === "desktop"
          ? "desktop"
          : platform === "unknown"
            ? "mobile"
            : deviceTypeFromUa(ua, platform) === "tablet"
              ? "tablet"
              : "mobile",
      deviceName: hintedName || `${platformLabel(platform)} device`,
      browser: appVersion ? `${appLabel} ${appVersion}` : appLabel,
      appVersion,
      userAgent: ua ? ua.slice(0, 200) : null,
    };
  }

  const platform = platformFromUa(ua);
  const { name, version } = browserFromUa(ua);
  return {
    client,
    platform,
    deviceType: deviceTypeFromUa(ua, platform),
    deviceName: `${name} on ${platformLabel(platform)}`,
    browser: version ? `${name} ${version}` : name,
    appVersion: null,
    userAgent: ua ? ua.slice(0, 200) : null,
  };
}

/**
 * Reduce an IP address to a coarse hint (IPv4 /24, IPv6 /48). Full addresses
 * are never stored. Returns null when the value is not a plausible IP.
 */
export function maskIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() || "";
  const v4 = first.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const parts = v4.slice(1, 5).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
  }
  if (first.includes(":") && /^[0-9a-fA-F:.]+$/.test(first)) {
    const groups = first.split(":").filter((g, i, a) => g !== "" || i === 0 || i === a.length - 1);
    const head = groups.slice(0, 3).map((g) => g || "0");
    if (head.length === 0) return null;
    return `${head.join(":")}::x`;
  }
  return null;
}
