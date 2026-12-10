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

export async function GET(req: Request) {
  const appBase = getAppBaseUrl();
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const oauthError = searchParams.get("error");

  const fail = (msg: string) => {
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

  if (!saved || saved.state !== state) {
    return fail("Sign-in session expired or state mismatch. Please try again.");
  }

  const clientId = getOAuthClientId();
  const clientSecret = getOAuthClientSecret();
  const redirectUri = saved.redirectUri || `${appBase}/api/auth/callback/sse`;
  const accountsBase = getAccountsBaseUrl();

  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: saved.verifier,
  });

  const tokenHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (clientSecret) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    tokenHeaders.Authorization = `Basic ${basic}`;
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
    const loc = `${MOBILE_APP_SCHEME}://auth?token=${encodeURIComponent(token)}${saved.pinReset ? "&pin_reset=1" : ""}`;
    return new Response(null, {
      status: 302,
      headers: {
        Location: loc,
        "Cache-Control": "no-store",
        "Set-Cookie": `${OAUTH_STATE_COOKIE}=; Path=/; Max-Age=0`,
      },
    });
  }

  const res = NextResponse.redirect(new URL(target, appBase));
  res.cookies.delete(OAUTH_STATE_COOKIE);
  res.cookies.set(
    SESSION_COOKIE,
    encryptCookiePayload(sessionPayload),
    getCookieSecurityOptions(Math.floor(SESSION_MAX_AGE_MS / 1000))
  );
  return res;
}
