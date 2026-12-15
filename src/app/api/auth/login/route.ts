import crypto from "crypto";
import { NextResponse } from "next/server";
import {
  OAUTH_STATE_COOKIE,
  createPkcePair,
  encryptCookiePayload,
  getAccountsBaseUrl,
  getAppBaseUrl,
  getCookieSecurityOptions,
  getOAuthClientId,
} from "@/lib/auth";
import { getLoginScopesForVault } from "@/lib/scope-enforcement";
import { isValidPublicSessionId } from "@/lib/session-registry";
import { isValidDesktopState, parseDesktopRedirect } from "@/lib/desktop-auth";
import {
  normalizePlatform,
  sanitizeLabel,
  sanitizeVersion,
} from "@/lib/device-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const rawNext = searchParams.get("next") || "/vault";
  // Desktop app: same flow as a native app, but the token is handed to a loopback listener (see desktop-auth.ts).
  const desktop = searchParams.get("desktop") === "1";
  const desktopRedirect = desktop ? parseDesktopRedirect(searchParams.get("desktop_redirect")) : null;
  const desktopState = desktop ? searchParams.get("desktop_state") : null;
  const mobile = searchParams.get("mobile") === "1" || desktop;
  const pinReset = searchParams.get("pin_reset") === "1";
  // Re-auth (PIN reset) can ask to replace the caller's previous session. The
  // callback only honours it for a session owned by the user who just signed in.
  const rawReplace = searchParams.get("replace_session");
  const replaceSession = isValidPublicSessionId(rawReplace) ? rawReplace : null;
  // Native app device labels (untrusted display text, sanitized + length-limited).
  const device = mobile
    ? {
        name: sanitizeLabel(searchParams.get("device_name"), 60),
        platform: normalizePlatform(searchParams.get("platform")),
        appVersion: sanitizeVersion(searchParams.get("app_version")),
      }
    : null;
  const nextPath =
    rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/vault";

  if (desktop && (!desktopRedirect || !isValidDesktopState(desktopState))) {
    return NextResponse.json({ error: "Invalid desktop sign-in request." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  const clientId = getOAuthClientId();
  if (!clientId) {
    return NextResponse.redirect(
      new URL(
        `/sign-in?error=${encodeURIComponent(
          "SSE_CLIENT_ID is not configured in environment variables."
        )}`,
        getAppBaseUrl()
      )
    );
  }

  const statePrefix = desktop ? "d." : mobile ? "m." : "w.";
  const state = `${statePrefix}${crypto.randomBytes(24).toString("base64url")}`;
  const { verifier, challenge } = createPkcePair();
  const redirectUri = `${getAppBaseUrl()}/api/auth/callback/sse`;

  const authUrl = new URL(`${getAccountsBaseUrl()}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  const requestedScopes = await getLoginScopesForVault();
  authUrl.searchParams.set("scope", requestedScopes.join(" "));
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const payload = encryptCookiePayload({
    state,
    verifier,
    nextPath,
    mobile,
    desktop,
    desktopRedirect,
    desktopState,
    pinReset,
    device,
    replaceSession,
    redirectUri,
    requestedScopes,
    createdAt: Date.now(),
  });

  const res = NextResponse.redirect(authUrl.toString());
  res.headers.set(
    "Cache-Control",
    "private, no-store, no-cache, must-revalidate, max-age=0"
  );
  res.cookies.set(OAUTH_STATE_COOKIE, payload, getCookieSecurityOptions(600));
  return res;
}
