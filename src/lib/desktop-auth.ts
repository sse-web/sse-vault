/**
 * Desktop app sign-in hand-off (RFC 8252 "loopback interface redirect").
 *
 * The desktop app opens the normal SSE Accounts sign-in in the system browser and asks this server to deliver the
 * resulting session token to a one-off HTTP listener on 127.0.0.1. Compared with a custom URL scheme (what the
 * mobile apps use), a loopback listener cannot be claimed by another installed application ahead of time, and
 * needs no OS protocol registration, which is unreliable across Linux desktops and portable Windows builds.
 *
 * Everything here is pure so it is unit tested without Next.js. The redirect target is validated TWICE: when sign-in
 * starts and again when the token is delivered. Only the exact shape  http://127.0.0.1:<port>/callback  is accepted,
 * so this can never be used as an open redirect to a remote host.
 */

export const DESKTOP_CALLBACK_PATH = "/callback";
const STATE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/** Returns the normalised redirect URL, or null if it is not an acceptable loopback callback. */
export function parseDesktopRedirect(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 100) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:") return null;
  if (u.hostname !== "127.0.0.1") return null; // not "localhost": DNS can be rebound, the IP literal cannot
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== DESKTOP_CALLBACK_PATH) return null;
  if (!/^\d{4,5}$/.test(u.port)) return null;
  const port = Number(u.port);
  if (port < 1024 || port > 65535) return null;
  return `http://127.0.0.1:${port}${DESKTOP_CALLBACK_PATH}`;
}

export function isValidDesktopState(state: unknown): state is string {
  return typeof state === "string" && STATE_PATTERN.test(state);
}

/** Builds the final redirect carrying the session token back to the desktop app. Null if either input is invalid. */
export function buildDesktopRedirect(redirect: unknown, token: string, state: unknown): string | null {
  const base = parseDesktopRedirect(typeof redirect === "string" ? redirect : null);
  if (!base || !isValidDesktopState(state) || !token) return null;
  return `${base}?token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}`;
}
