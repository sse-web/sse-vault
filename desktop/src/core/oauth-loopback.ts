import { randomBytes, timingSafeEqual } from "node:crypto";
import type * as HttpModule from "node:http";

/**
 * Desktop sign-in through the system browser with a loopback redirect (RFC 8252).
 *
 * 1. The app starts a listener on 127.0.0.1 (random port) and creates a random `state`.
 * 2. It opens <server>/api/auth/login?desktop=1&desktop_redirect=http://127.0.0.1:PORT/callback&desktop_state=...
 *    The user signs in with SSE Accounts in their real browser (where password managers, passkeys and SSO work).
 * 3. The server registers a "desktop" session and redirects the browser to the listener with the session token.
 * 4. The listener checks the Host header (DNS-rebinding defence) and `state` (constant time), accepts exactly ONE
 *    valid callback, immediately redirects the browser to a static page so the token does not stay in its history,
 *    and shuts down.
 */
export function newState(): string {
  return randomBytes(24).toString("base64url");
}

export function buildLoginUrl(p: {
  apiBase: string;
  port: number;
  state: string;
  deviceName: string;
  platform: string;
  appVersion: string;
}): string {
  const q = new URLSearchParams({
    desktop: "1",
    desktop_redirect: `http://127.0.0.1:${p.port}/callback`,
    desktop_state: p.state,
    device_name: p.deviceName,
    platform: p.platform,
    app_version: p.appVersion,
    next: "/vault",
  });
  return `${p.apiBase}/api/auth/login?${q.toString()}`;
}

const DONE_PAGE = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>SSE Vault</title>
<style>body{font:16px system-ui,sans-serif;background:#09090b;color:#fafafa;display:grid;place-items:center;height:100vh;margin:0}main{text-align:center;max-width:28rem;padding:1.5rem}h1{font-size:1.25rem}p{color:#a1a1aa}</style>
<main><h1>Signed in to SSE Vault</h1><p>You can close this tab and return to the desktop app.</p></main>`;

export interface LoopbackHandle {
  port: number;
  /** Resolves with the session token, rejects on timeout or cancel. */
  result: Promise<string>;
  cancel(): void;
}

export function startLoopback(
  http: typeof HttpModule,
  opts: { state: string; timeoutMs?: number }
): Promise<LoopbackHandle> {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let resolveResult!: (t: string) => void;
    let rejectResult!: (e: Error) => void;
    const result = new Promise<string>((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });
    result.catch(() => undefined); // an unobserved rejection must not crash the app

    const expected = Buffer.from(opts.state);
    const send = (res: HttpModule.ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        ...headers,
      });
      res.end(body);
    };

    const server = http.createServer((req, res) => {
      const port = (server.address() as { port: number } | null)?.port;
      // DNS-rebinding defence: only requests addressed to our literal loopback origin.
      if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 400, "Bad request");
      if (req.method !== "GET") return send(res, 405, "Method not allowed");
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);

      if (url.pathname === "/done") return send(res, 200, DONE_PAGE);
      if (url.pathname !== "/callback") return send(res, 404, "Not found");
      if (settled) return send(res, 410, "This sign-in link was already used.");

      const state = url.searchParams.get("state") || "";
      const token = url.searchParams.get("token") || "";
      const got = Buffer.from(state);
      const stateOk = got.length === expected.length && timingSafeEqual(got, expected);
      if (!stateOk || !token) return send(res, 400, "Invalid sign-in response.");

      settled = true;
      clearTimeout(timer);
      send(res, 302, "", { Location: "/done" }); // drop the token from the browser's address bar/history
      resolveResult(token);
      setTimeout(() => server.close(), 5_000).unref?.();
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.close();
      rejectResult(new Error("Sign-in timed out. Please try again."));
    }, opts.timeoutMs ?? 5 * 60_000);
    timer.unref?.();

    server.on("error", (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectStart(e);
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolveStart({
        port,
        result,
        cancel: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          server.close();
          rejectResult(new Error("Sign-in cancelled."));
        },
      });
    });
  });
}
