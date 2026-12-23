import Constants from "expo-constants";

export const API_BASE = "https://sse-vault-amber.vercel.app";
export const APP_SCHEME = "ssevault";
export const APP_VERSION = "3.0.0";
export const GITHUB_REPO = "sse-web/sse-vault";

/**
 * Optional Ed25519 public key (base64 raw 32-byte or SPKI DER) embedded at
 * build time by `mobile/scripts/configure-ota.mjs` from `MANIFEST_SIGNING_PUBLIC_KEY`.
 * Never store a private signing key in the app bundle.
 */
export const MANIFEST_PUBLIC_KEY: string = String(
  (Constants.expoConfig?.extra as Record<string, unknown> | undefined)
    ?.manifestPublicKey ?? ""
).trim();
