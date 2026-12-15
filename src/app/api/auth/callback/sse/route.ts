import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  MOBILE_APP_SCHEME,
  OAUTH_STATE_COOKIE,
  SESSION_COOKIE,
  decryptCookiePayload,
  encryptCookiePayload,
  getSession,
  getAccountsBaseUrl,
  getAppBaseUrl,
  getCookieSecurityOptions,
  getOAuthClientId,
  getOAuthClientSecret,
  type StoredVaultSession,
} from "@/lib/auth";
import { migrateAndDropBetterAuthCollections } from "@/lib/legacy-auth-cleanup";
import { logVaultActivity } from "@/lib/activity";
import {
  SESSION_MAX_AGE_MS,
  registerSession,
  isNewDeviceForUser,
  revokeSession,
} from "@/lib/session-registry";
import { notify } from "@/lib/notifications";
import { describeDevice } from "@/lib/device-info";
import { buildDesktopRedirect } from "@/lib/desktop-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface OAuthStatePayload {
  state: string;
  verifier: string;
  nextPath: string;
  mobile?: boolean;
  desktop?: boolean;
  desktopRedirect?: string | null;
  desktopState?: string | null;
  pinReset?: boolean;
  replaceSession?: string | null;
  device?: { name?: string; platform?: string; appVersion?: string | null } | null;
  redirectUri?: string;
  requestedScopes?: string[];
  createdAt: number;
}

interface CompletedMobileHandoff {
  appUrl: string;
  intentUrl: string;
  userName: string;
  expiresAt: number;
}

declare global {
  // eslint-disable-next-line no-var
  var _sseVaultMobileHandoffCache:
    | Map<string, CompletedMobileHandoff>
    | undefined;
  // eslint-disable-next-line no-var
  var _sseVaultMobileHandoffInflight:
    | Map<string, Promise<CompletedMobileHandoff | null>>
    | undefined;
}

function getMobileHandoffCache(): Map<string, CompletedMobileHandoff> {
  if (!globalThis._sseVaultMobileHandoffCache) {
    globalThis._sseVaultMobileHandoffCache = new Map();
  }
  const now = Date.now();
  for (const [k, v] of globalThis._sseVaultMobileHandoffCache.entries()) {
    if (v.expiresAt <= now) globalThis._sseVaultMobileHandoffCache.delete(k);
  }
  return globalThis._sseVaultMobileHandoffCache;
}

function getMobileHandoffInflight(): Map<
  string,
  Promise<CompletedMobileHandoff | null>
> {
  if (!globalThis._sseVaultMobileHandoffInflight) {
    globalThis._sseVaultMobileHandoffInflight = new Map();
  }
  return globalThis._sseVaultMobileHandoffInflight;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildMobileHandoffResponse(handoff: CompletedMobileHandoff): Response {
  const safeName = escapeHtml(handoff.userName || "SSE User");
  const safeAppUrl = escapeHtml(handoff.appUrl);
  const safeIntentUrl = escapeHtml(handoff.intentUrl);
  const jsAppUrl = JSON.stringify(handoff.appUrl);

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Returning to SSE Vault…</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px}
    .card{max-width:380px;width:100%;background:#18181b;border:1px solid #27272a;border-radius:24px;padding:28px;text-align:center}
    h1{margin:0 0 8px;font-size:20px;font-weight:800}
    p{margin:0 0 20px;font-size:13px;color:#a1a1aa;line-height:1.5}
    .btn{display:block;width:100%;box-sizing:border-box;padding:14px 18px;border-radius:14px;background:#f59e0b;color:#09090b;font-weight:800;font-size:14px;text-decoration:none}
    .alt{display:inline-block;margin-top:14px;font-size:12px;color:#fbbf24;text-decoration:underline}
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in as ${safeName}</h1>
    <p>Returning you to the SSE Vault mobile app. If it does not open automatically, tap the button below.</p>
    <a class="btn" id="open-app" href="${safeAppUrl}">Open SSE Vault App</a>
    <a class="alt" href="${safeIntentUrl}">Android direct launch fallback</a>
  </div>
  <script>
    (function(){
      try { window.location.replace(${jsAppUrl}); } catch (e) {}
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": `${OAUTH_STATE_COOKIE}=; Path=/; Max-Age=0`,
    },
  });
}

function buildMobileErrorResponse(msg: string, appBase: string): Response {
  const retryUrl = `${appBase}/api/auth/login?mobile=1`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>SSE Vault Mobile Sign-In</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px}
    .card{max-width:380px;width:100%;background:#18181b;border:1px solid #3f3f46;border-radius:24px;padding:28px;text-align:center}
    h1{margin:0 0 8px;font-size:18px;font-weight:800}
    p{margin:0 0 20px;font-size:13px;color:#fda4af;line-height:1.5}
    .btn{display:block;width:100%;box-sizing:border-box;padding:13px 16px;border-radius:14px;background:#f59e0b;color:#09090b;font-weight:800;font-size:14px;text-decoration:none}
  </style>
</head>
<body>
  <div class="card">
    <h1>Mobile sign-in could not finish</h1>
    <p>${escapeHtml(msg)}</p>
    <a class="btn" href="${escapeHtml(retryUrl)}">Try Sign-In Again</a>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Set-Cookie": `${OAUTH_STATE_COOKIE}=; Path=/; Max-Age=0`,
    },
  });
}

export async function GET(req: Request) {
  const appBase = getAppBaseUrl();
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const oauthError = searchParams.get("error");

  // 1. Replay or join an in-flight mobile handoff if the browser fired a duplicate callback
  if (code) {
    const cachedMobile = getMobileHandoffCache().get(code);
    if (cachedMobile && cachedMobile.expiresAt > Date.now()) {
      return buildMobileHandoffResponse(cachedMobile);
    }
    const inflightMobile = getMobileHandoffInflight().get(code);
    if (inflightMobile) {
      const shared = await inflightMobile;
      if (shared) return buildMobileHandoffResponse(shared);
    }
  }

  let isMobileFlow = Boolean(state && state.startsWith("m."));

  const fail = (msg: string) => {
    if (isMobileFlow) {
      return buildMobileErrorResponse(msg, appBase);
    }
    const res = NextResponse.redirect(
      new URL(`/sign-in?error=${encodeURIComponent(msg)}`, appBase)
    );
    res.cookies.delete(OAUTH_STATE_COOKIE);
    return res;
  };

  if (oauthError) {
    return fail(
      searchParams.get("error_description") ||
        `SSE Accounts sign-in cancelled (${oauthError}).`
    );
  }
  if (!code || !state) {
    return fail("Missing authorization code or state from SSE Accounts.");
  }

  const jar = await cookies();
  const rawState = jar.get(OAUTH_STATE_COOKIE)?.value;
  const saved = rawState
    ? decryptCookiePayload<OAuthStatePayload>(rawState)
    : null;

  if (saved?.mobile && !saved?.desktop) {
    isMobileFlow = true;
  }

  if (!saved || saved.state !== state) {
    return fail("Sign-in session expired or state mismatch. Please try again.");
  }

  let resolveInflight: (v: CompletedMobileHandoff | null) => void = () => {};
  let settled = false;
  const settleMobileInflight = (v: CompletedMobileHandoff | null) => {
    if (settled) return;
    settled = true;
    resolveInflight(v);
  };
  const inflightMap = getMobileHandoffInflight();
  if (saved.mobile && !saved.desktop) {
    const p = new Promise<CompletedMobileHandoff | null>((resolve) => {
      resolveInflight = resolve;
    });
    inflightMap.set(code, p);
  }

  try {

  const clientId = getOAuthClientId();
  const clientSecret = getOAuthClientSecret();
  const redirectUri = saved.redirectUri || `${appBase}/api/auth/callback/sse`;
  const accountsBase = getAccountsBaseUrl();

  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: saved.verifier,
  });

  const tokenHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (clientSecret) {
    const basic = Buffer.from(
      `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      "utf8"
    ).toString("base64");
    tokenHeaders.Authorization = `Basic ${basic}`;
  } else {
    tokenBody.set("client_id", clientId);
  }

  const tokenRes = await fetch(`${accountsBase}/api/auth/oauth2/token`, {
    method: "POST",
    headers: tokenHeaders,
    body: tokenBody.toString(),
    cache: "no-store",
  });

  if (!tokenRes.ok) {
    return fail("Could not exchange SSE Accounts authorization code.");
  }

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
  };
  if (!tokenData.access_token) {
    return fail("SSE Accounts did not return an access token.");
  }

  const userRes = await fetch(`${accountsBase}/api/auth/oauth2/userinfo`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/json",
    },
    cache: "no-store",
  });

  if (!userRes.ok) {
    return fail("Could not load your SSE Accounts profile.");
  }

  const claims = (await userRes.json()) as Record<string, unknown>;
  const sub = String(claims.sub || "").trim();
  if (!sub) return fail("Invalid SSE Accounts user payload.");

  const email =
    typeof claims.email === "string" && claims.email.trim()
      ? claims.email.trim()
      : `${sub}@sse-world.local`;

  try {
    await migrateAndDropBetterAuthCollections({ sub, email });
  } catch (err) {
    console.error("[Auth Callback] Legacy Better Auth cleanup warning:", err);
  }

  const picture =
    typeof claims.picture === "string"
      ? claims.picture
      : typeof claims.image === "string"
        ? claims.image
        : null;

  // Register the session server-side BEFORE issuing a token. If the registry is
  // unavailable the sign-in fails closed rather than minting an unrevocable token.
  const reqHeaders = req.headers;
  const hints = {
    userAgent: reqHeaders.get("user-agent"),
    ip: reqHeaders.get("x-forwarded-for") || reqHeaders.get("x-real-ip"),
    native: Boolean(saved.mobile),
  };
  let registered;
  try {
    registered = await registerSession({
      userId: sub,
      native: Boolean(saved.mobile),
      desktop: Boolean(saved.desktop),
      hints,
      deviceHints: saved.mobile
        ? {
            deviceName: saved.device?.name,
            platform: saved.device?.platform,
            appVersion: saved.device?.appVersion,
          }
        : null,
    });
  } catch (err) {
    console.error(
      "[Auth Callback] Session registration failed:",
      err instanceof Error ? err.name : "unknown"
    );
    return fail("Could not start a secure session. Please try again.");
  }

  // Re-authentication on the same browser (e.g. PIN reset) replaces the old
  // session instead of leaving an orphaned, still-active registry entry.
  // (revokeSession filters on the authenticated user id, so a crafted
  // replace_session value can never end someone else's session.)
  try {
    if (!saved.mobile) {
      const previous = await getSession();
      if (previous && previous.user.sub === sub) {
        await revokeSession(sub, previous.sessionId, "replaced");
      }
    } else if (saved.replaceSession) {
      await revokeSession(sub, saved.replaceSession, "replaced");
    }
  } catch {
    /* non-fatal */
  }

  const deviceLabel = describeDevice({
    userAgent: hints.userAgent,
    native: Boolean(saved.mobile),
    desktop: Boolean(saved.desktop),
    hints: saved.mobile
      ? {
          deviceName: saved.device?.name,
          platform: saved.device?.platform,
          appVersion: saved.device?.appVersion,
        }
      : null,
  }).deviceName;

  await logVaultActivity(
    sub,
    "sign_in",
    saved.pinReset
      ? `Re-authenticated via SSE Accounts for Vault PIN reset (${deviceLabel})`
      : saved.desktop
        ? `Signed in on SSE Vault desktop (${deviceLabel})`
        : saved.mobile
        ? `Signed in on SSE Vault app (${deviceLabel})`
        : `Signed in on SSE Vault web (${deviceLabel})`
  );

  // Security notification for a sign-in from a kind of device never seen before.
  // Never blocks or fails the sign-in.
  try {
    if (!saved.pinReset && (await isNewDeviceForUser(sub, registered.publicId))) {
      void notify({
        userId: sub,
        email,
        name: String(claims.name || claims.preferred_username || claims.username || email),
        type: "new_device_signin",
        dedupeKey: `new_device:${registered.publicId}`,
        title: "New device signed in",
        body: `Your SSE Vault was signed in on a new device: ${deviceLabel} (${saved.desktop ? "desktop app" : saved.mobile ? "app" : "web"}). If this was not you, open Devices & Sessions and sign it out.`,
      });
    }
  } catch {
    /* notifications are best effort */
  }

  const sessionPayload: StoredVaultSession = {
    user: {
      sub,
      name: String(
        claims.name || claims.preferred_username || claims.username || email
      ),
      username: typeof claims.username === "string" ? claims.username : null,
      email,
      image: picture,
      discordId:
        typeof claims.discord_id === "string" ? claims.discord_id : null,
      sseRole: typeof claims.sse_role === "string" ? claims.sse_role : "member",
    },
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || null,
    scopes:
      typeof tokenData.scope === "string" && tokenData.scope.trim()
        ? tokenData.scope.trim().split(/\s+/).filter(Boolean)
        : Array.isArray(saved.requestedScopes) && saved.requestedScopes.length > 0
          ? saved.requestedScopes
          : ["openid", "profile", "email", "offline_access"],
    expiresAt: registered.expiresAt,
    pinResetFreshAt: saved.pinReset ? Date.now() : null,
    sid: registered.sid,
    iat: registered.iat,
  };

  const baseTarget =
    saved.nextPath &&
    saved.nextPath.startsWith("/") &&
    !saved.nextPath.startsWith("//")
      ? saved.nextPath
      : "/vault";

  const target = saved.pinReset
    ? `${baseTarget}${baseTarget.includes("?") ? "&" : "?"}pin_reset=1`
    : baseTarget;

  if (saved.desktop) {
    // Deliver the token to the desktop app's loopback listener (re-validated here: never an open redirect).
    const loc = buildDesktopRedirect(saved.desktopRedirect, encryptCookiePayload(sessionPayload), saved.desktopState);
    if (!loc) return fail("Desktop sign-in could not be completed. Please try again from the app.");
    return new Response(null, {
      status: 302,
      headers: {
        Location: loc,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `${OAUTH_STATE_COOKIE}=; Path=/; Max-Age=0`,
      },
    });
  }

  if (saved.mobile) {
    const token = encryptCookiePayload(sessionPayload);
    const qs = `token=${encodeURIComponent(token)}${saved.pinReset ? "&pin_reset=1" : ""}`;
    const appUrl = `${MOBILE_APP_SCHEME}://auth?${qs}`;
    const intentUrl = `intent://auth?${qs}#Intent;scheme=${MOBILE_APP_SCHEME};package=com.sse.vault;end`;
    const handoff: CompletedMobileHandoff = {
      appUrl,
      intentUrl,
      userName: sessionPayload.user.name,
      expiresAt: Date.now() + 90_000,
    };
    getMobileHandoffCache().set(code, handoff);
    settleMobileInflight(handoff);
    return buildMobileHandoffResponse(handoff);
  }

  const res = NextResponse.redirect(new URL(target, appBase));
  res.cookies.delete(OAUTH_STATE_COOKIE);
  res.cookies.set(
    SESSION_COOKIE,
    encryptCookiePayload(sessionPayload),
    getCookieSecurityOptions(Math.floor(SESSION_MAX_AGE_MS / 1000))
  );
  return res;
  } finally {
    settleMobileInflight(null);
    inflightMap.delete(code);
  }
}
