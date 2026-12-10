/** Production server. Not user-configurable in release builds, so a tampered config file cannot redirect the session token. */
export const API_BASE = "https://sse-vault-amber.vercel.app";
/** Dev override (only honoured when the app is NOT packaged): SSE_VAULT_API_BASE=http://127.0.0.1:3000 */
export const DEV_API_ENV = "SSE_VAULT_API_BASE";
