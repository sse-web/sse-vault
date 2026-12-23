export type VaultHttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface VaultApiEndpoint {
  method: VaultHttpMethod;
  path: string;
  service: "SSE Vault";
  description: string;
  protected: boolean;
}

export interface VaultApiRouteGroup {
  path: string;
  methods: VaultHttpMethod[];
  protected: boolean;
  description: string;
}

export const VAULT_API_ENDPOINTS: VaultApiEndpoint[] = [
  // Core Vault CRUD
  {
    method: "GET",
    path: "/api/vault",
    service: "SSE Vault",
    description: "List and decrypt saved logins, secure notes, payment cards, and TOTP items.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault",
    service: "SSE Vault",
    description: "Create a new encrypted vault item (login, note, card, or TOTP entry).",
    protected: true,
  },
  {
    method: "PATCH",
    path: "/api/vault/[id]",
    service: "SSE Vault",
    description: "Update an existing vault item, credentials, tags, or recovery codes.",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/[id]",
    service: "SSE Vault",
    description: "Move a vault item to Trash or permanently delete it.",
    protected: true,
  },
  {
    method: "PATCH",
    path: "/api/vault/[id]/codes",
    service: "SSE Vault",
    description: "Mark individual backup/recovery security codes as used or unused.",
    protected: true,
  },

  // Bulk, Trash, Categorize & Sharing
  {
    method: "POST",
    path: "/api/vault/bulk",
    service: "SSE Vault",
    description: "Perform bulk trash, restore, archive/unarchive, or category updates across multiple vault items.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/trash",
    service: "SSE Vault",
    description: "List soft-deleted vault items in the 30-day recovery trash.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/trash",
    service: "SSE Vault",
    description: "Restore trashed vault items or empty trash permanently.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/auto-categorize",
    service: "SSE Vault",
    description: "Automatically categorize vault items by detected website domain.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/share",
    service: "SSE Vault",
    description: "Generate a one-time expiring encrypted share link for a secret.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/share/[token]",
    service: "SSE Vault",
    description: "Inspect metadata of an encrypted one-time secret share link.",
    protected: false,
  },
  {
    method: "POST",
    path: "/api/share/[token]",
    service: "SSE Vault",
    description: "Reveal and burn an encrypted one-time secret share link.",
    protected: false,
  },

  // Security, Activity, Health & PIN
  {
    method: "GET",
    path: "/api/vault/activity",
    service: "SSE Vault",
    description: "Read recent 24-hour vault security and unlock activity logs.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/breach-check",
    service: "SSE Vault",
    description: "Check stored passwords against HIBP k-anonymity breach hashes; failed lookups are reported as unchecked, never as safe.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/reauth",
    service: "SSE Vault",
    description: "Re-confirm the Vault PIN; returns a 5-minute, session-bound token (header x-vault-reauth) for sensitive actions. Shares the PIN lockout.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/passkeys",
    service: "SSE Vault",
    description: "List registered passkeys with metadata (no key material).",
    protected: true,
  },
  {
    method: "PATCH",
    path: "/api/vault/passkeys/[id]",
    service: "SSE Vault",
    description: "Rename a passkey.",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/passkeys/[id]",
    service: "SSE Vault",
    description: "Remove a passkey. Requires the x-vault-reauth header.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/notifications",
    service: "SSE Vault",
    description: "List the user's security notifications and unread count.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/notifications",
    service: "SSE Vault",
    description: "Mark notifications read ({action:'read',ids} or {action:'read_all'}).",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/notification-preferences",
    service: "SSE Vault",
    description: "Per-event in-app/email notification preferences.",
    protected: true,
  },
  {
    method: "PUT",
    path: "/api/vault/notification-preferences",
    service: "SSE Vault",
    description: "Update notification preferences (partial updates allowed).",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/breach-monitor",
    service: "SSE Vault",
    description: "Scheduled breach-check settings.",
    protected: true,
  },
  {
    method: "PUT",
    path: "/api/vault/breach-monitor",
    service: "SSE Vault",
    description: "Enable/disable scheduled breach checks and set frequency (daily|weekly).",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/[id]/reveal",
    service: "SSE Vault",
    description: "Reveal the full details of ONE wallet record. Requires the x-vault-reauth header (PIN re-authentication). Audited.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/folders",
    service: "SSE Vault",
    description: "List the caller's folders with entry counts.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/folders",
    service: "SSE Vault",
    description: "Create a folder.",
    protected: true,
  },
  {
    method: "PATCH",
    path: "/api/vault/folders/[id]",
    service: "SSE Vault",
    description: "Rename or recolour a folder.",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/folders/[id]",
    service: "SSE Vault",
    description: "Delete a folder. Entries are never deleted: they move to No folder.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/tags",
    service: "SSE Vault",
    description: "List the caller's tags with counts.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/share",
    service: "SSE Vault",
    description: "Create a revocable, time-limited share link (fields, expiry, max views, optional passcode). The key is only in the URL fragment.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/shares",
    service: "SSE Vault",
    description: "List the caller's share links (status, views, expiry).",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/shares/[id]",
    service: "SSE Vault",
    description: "Revoke a share link immediately.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/shares/[id]/events",
    service: "SSE Vault",
    description: "Access audit log of one share link.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/s/[id]",
    service: "SSE Vault",
    description: "PUBLIC status of a share link (never consumes a view, never returns ciphertext).",
    protected: false,
  },
  {
    method: "POST",
    path: "/api/s/[id]/access",
    service: "SSE Vault",
    description: "PUBLIC: consume one view and receive the still-encrypted payload (passcode if required). The browser decrypts with the key from the URL fragment.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/vault/security-overview",
    service: "SSE Vault",
    description: "Account-level Security Dashboard data: vault protection, session summary, backup status, last breach check and recent security activity.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/breach-check",
    service: "SSE Vault",
    description: "Return the last stored breach-check summary (no network call; ids, counts and timestamps only).",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/devices",
    service: "SSE Vault",
    description: "List the signed-in user's registered web and native sessions (device, client, created, last active, status).",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/devices/[id]",
    service: "SSE Vault",
    description: "Revoke one of the user's other device sessions. The current session cannot be revoked here.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/devices/revoke-others",
    service: "SSE Vault",
    description: "Sign out every other device while keeping the current session.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/backup/verify",
    service: "SSE Vault",
    description: "Verify a .ssevault backup (format, version, passphrase, integrity checksum, entries) without importing anything.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/pin",
    service: "SSE Vault",
    description: "Check 6-digit Vault PIN lock status, auto-lock timer, and alert settings.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/pin",
    service: "SSE Vault",
    description: "Setup, verify, lock, change, reset Vault PIN, or update security preferences.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/pin/email-reset",
    service: "SSE Vault",
    description: "Validate an email-delivered Vault PIN reset token.",
    protected: false,
  },
  {
    method: "POST",
    path: "/api/vault/pin/email-reset",
    service: "SSE Vault",
    description: "Complete Vault PIN reset using a single-use email reset token.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/vault/webauthn/authenticate",
    service: "SSE Vault",
    description: "Generate WebAuthn biometric/passkey unlock challenge options.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/webauthn/authenticate",
    service: "SSE Vault",
    description: "Verify WebAuthn assertion to unlock the Vault without typing PIN.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/vault/webauthn/register",
    service: "SSE Vault",
    description: "List registered biometric/passkey unlock devices or start registration.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/webauthn/register",
    service: "SSE Vault",
    description: "Register a new WebAuthn biometric unlock credential.",
    protected: true,
  },
  {
    method: "DELETE",
    path: "/api/vault/webauthn/register",
    service: "SSE Vault",
    description: "Remove a registered WebAuthn unlock credential.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/reencrypt",
    service: "SSE Vault",
    description: "Re-encrypt all vault secrets with the active encryption key.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/email-test",
    service: "SSE Vault",
    description: "Send a test security alert email through SSE Accounts /api/email.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/cleanup-legacy-auth",
    service: "SSE Vault",
    description: "Clean up legacy pre-SSO auth records for the current account.",
    protected: true,
  },

  // Import & Export
  {
    method: "GET",
    path: "/api/vault/export",
    service: "SSE Vault",
    description: "Download vault backup as JSON or CSV.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/export",
    service: "SSE Vault",
    description: "Generate a password-encrypted SSE Vault backup archive.",
    protected: true,
  },
  {
    method: "POST",
    path: "/api/vault/import",
    service: "SSE Vault",
    description: "Bulk-import passwords from CSV, JSON, Chrome, Bitwarden, or SSE backup.",
    protected: true,
  },

  // Session, Discovery, Health & APK
  {
    method: "GET",
    path: "/api/me",
    service: "SSE Vault",
    description: "Return active SSE Vault session profile, granted OAuth scopes, and PIN status.",
    protected: true,
  },
  {
    method: "GET",
    path: "/api/endpoints",
    service: "SSE Vault",
    description: "List all SSE Vault API URLs and supported HTTP methods for SSE Accounts discovery.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/health",
    service: "SSE Vault",
    description: "Health and MongoDB connectivity check.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/apk/latest",
    service: "SSE Vault",
    description: "Return latest SSE Vault Android release metadata, signed update manifest, and differential patch compatibility plan.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/apk/manifest",
    service: "SSE Vault",
    description: "Return the verbatim Ed25519-signed release-manifest.json for the latest Android release.",
    protected: false,
  },
  {
    method: "GET",
    path: "/api/apk/download",
    service: "SSE Vault",
    description: "Redirect to or stream the latest SSE Vault Android APK, differential patch, or archived AAB build.",
    protected: false,
  },
];

export function getGroupedVaultRoutes(): VaultApiRouteGroup[] {
  const map = new Map<string, VaultApiRouteGroup>();
  for (const ep of VAULT_API_ENDPOINTS) {
    const existing = map.get(ep.path);
    if (existing) {
      if (!existing.methods.includes(ep.method)) {
        existing.methods.push(ep.method);
      }
    } else {
      map.set(ep.path, {
        path: ep.path,
        methods: [ep.method],
        protected: ep.protected,
        description: ep.description,
      });
    }
  }
  return Array.from(map.values());
}

function normalizePath(raw: string): string {
  let path = raw.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      /* keep raw */
    }
  }
  const qIdx = path.indexOf("?");
  if (qIdx >= 0) path = path.slice(0, qIdx);
  if (!path.startsWith("/")) path = `/${path}`;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function parseEndpointPattern(raw: string): {
  method: string | null;
  path: string;
} | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(GET|POST|PATCH|PUT|DELETE|ANY|\*)\s+(.+)$/i);
  if (match) {
    const m = match[1].toUpperCase();
    return {
      method: m === "ANY" || m === "*" ? null : m,
      path: normalizePath(match[2]),
    };
  }
  if (trimmed.startsWith("/") || /^https?:\/\//i.test(trimmed)) {
    return { method: null, path: normalizePath(trimmed) };
  }
  return null;
}

function matchPathPattern(patternPath: string, actualPath: string): boolean {
  const pNorm = normalizePath(patternPath);
  const aNorm = normalizePath(actualPath);
  if (pNorm === aNorm) return true;

  const pSegs = pNorm.split("/").filter(Boolean);
  const aSegs = aNorm.split("/").filter(Boolean);

  for (let i = 0; i < pSegs.length; i++) {
    const ps = pSegs[i];
    if (ps === "*" || /^\[\.\.\.[^\]]+\]$/.test(ps)) {
      return true;
    }
    if (i >= aSegs.length) return false;
    const isDynamic =
      (/^\[[^\]]+\]$/.test(ps) && !ps.startsWith("[...")) || ps.startsWith(":");
    if (isDynamic) continue;
    if (ps.toLowerCase() !== aSegs[i].toLowerCase()) return false;
  }

  return pSegs.length === aSegs.length;
}

export function matchEndpointPattern(
  rawPattern: string,
  method: string,
  pathname: string
): boolean {
  const parsed = parseEndpointPattern(rawPattern);
  if (!parsed) return false;
  if (parsed.method && parsed.method !== method.toUpperCase()) {
    return false;
  }
  return matchPathPattern(parsed.path, pathname);
}

/**
 * Returns true if an SSE Accounts scope endpoint entry matches ANY route exposed by SSE Vault.
 */
export function isVaultEndpointPattern(rawPattern: string): boolean {
  const parsed = parseEndpointPattern(rawPattern);
  if (!parsed) return false;
  return VAULT_API_ENDPOINTS.some(
    (ep) =>
      (!parsed.method || parsed.method === ep.method) &&
      matchPathPattern(parsed.path, ep.path)
  );
}
