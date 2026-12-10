import { API_BASE, APP_VERSION } from "./config";
import type {
  ActivityEvent,
  Category,
  DeviceSession,
  Folder,
  ShareLink,
  ItemInput,
  PinStatus,
  TrashedItem,
  VaultItem,
  VaultUser,
} from "./types";

export const tokens: { session: string | null; pin: string | null } = {
  session: null,
  pin: null,
};

type Handlers = { onUnauthorized?: () => void; onLocked?: () => void };
const handlers: Handlers = {};
export function setApiHandlers(h: Handlers) {
  Object.assign(handlers, h);
}

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status: number, data: any) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "x-sse-client": "native",
    "x-sse-app-version": APP_VERSION,
    // Ask the server to withhold sensitive wallet fields until PIN re-authentication.
    "x-vault-wallet-masked": "1",
    ...(init.body ? { "Content-Type": "application/json" } : {}),
    ...((init.headers as Record<string, string>) || {}),
  };
  if (tokens.session) headers.Authorization = `Bearer ${tokens.session}`;
  if (tokens.pin) headers["x-vault-pin-token"] = tokens.pin;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  } catch {
    throw new ApiError("No connection. Check your internet and try again.", 0, null);
  }
  const data = await res.json().catch(() => null);

  // A wrong PIN is answered with 401 by BOTH PIN endpoints; it must not end the session.
  const isPinCheck = path === "/api/vault/pin" || path === "/api/vault/reauth";
  if (res.status === 401 && !isPinCheck) handlers.onUnauthorized?.();
  // 423 on the PIN endpoints means "too many attempts", not "session ended".
  if (res.status === 423 && !isPinCheck) handlers.onLocked?.();
  if (!res.ok) {
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data);
  }
  return data as T;
}

/** Error text plus the server's recovery guidance (backup errors carry one). */
export function describeError(e: unknown): string {
  const err = e as ApiError;
  const guidance = typeof err?.data?.guidance === "string" ? err.data.guidance : "";
  const details: string[] = Array.isArray(err?.data?.details) ? err.data.details.slice(0, 5) : [];
  return [err?.message || "Something went wrong.", ...details, guidance].filter(Boolean).join("\n\n");
}

export interface MeResponse {
  authenticated: boolean;
  user: VaultUser | null;
  pinStatus: PinStatus | null;
}

export const api = {
  me: () => request<MeResponse>("/api/me"),
  exportText: async (format: "json" | "csv", ids?: string[]) => {
    const q = ids && ids.length ? `&ids=${encodeURIComponent(ids.join(","))}` : "";
    const res = await fetch(`${API_BASE}/api/vault/export?format=${format}${q}`, {
      headers: {
        "x-sse-client": "native",
        Authorization: `Bearer ${tokens.session}`,
        "x-vault-pin-token": tokens.pin || "",
      },
    });
    if (!res.ok) throw new ApiError("Export failed. Unlock the vault and try again.", res.status, null);
    return res.text();
  },
  exportEncrypted: async (passphrase: string, ids?: string[]) => {
    const res = await fetch(`${API_BASE}/api/vault/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sse-client": "native",
        "x-sse-app-version": APP_VERSION,
        Authorization: `Bearer ${tokens.session}`,
        "x-vault-pin-token": tokens.pin || "",
      },
      body: JSON.stringify({ passphrase, ids }),
    });
    if (res.status === 401) handlers.onUnauthorized?.();
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      throw new ApiError(j?.error || "Encrypted export failed.", res.status, j);
    }
    return res.text();
  },
  importEntries: (body: unknown) =>
    request<any>("/api/vault/import", { method: "POST", body: JSON.stringify(body) }),
  testEmail: () =>
    request<{ ok: boolean; sentTo: string; from: string; provider: string }>(
      "/api/vault/email-test",
      { method: "POST", body: "{}" }
    ),
  autoCategorize: (forceAll = true) =>
    request<{ ok: boolean; scannedCount: number; updatedCount: number }>(
      "/api/vault/auto-categorize",
      { method: "POST", body: JSON.stringify({ forceAll }) }
    ),
  reencrypt: (oldHexKey?: string) =>
    request<{ ok: boolean; migratedCount: number; stillLockedCount: number }>(
      "/api/vault/reencrypt",
      {
        method: "POST",
        body: JSON.stringify(oldHexKey ? { oldHexKey } : {}),
      }
    ),
  breachCheck: () =>
    request<{
      ok: boolean;
      checkedCount: number;
      compromised: Array<{ id: string; count: number }>;
      checkedAt: string;
    }>("/api/vault/breach-check", { method: "POST", body: "{}" }),
  activity: async () => {
    const res = await request<{ events?: ActivityEvent[] }>("/api/vault/activity");
    return Array.isArray(res?.events) ? res.events : [];
  },
  trashList: async () => {
    const res = await request<{ items?: TrashedItem[] }>("/api/vault/trash");
    return Array.isArray(res?.items) ? res.items : [];
  },
  trashAction: (body: { action: "restore" | "delete" | "empty"; id?: string }) =>
    request<any>("/api/vault/trash", { method: "POST", body: JSON.stringify(body) }),
  bulk: (
    body:
      | { action: "trash" | "restore" | "archive" | "unarchive"; ids: string[] }
      | { action: "category"; ids: string[]; category: Category }
  ) =>
    request<{ ok: boolean; updatedCount: number }>("/api/vault/bulk", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createShare: (
    itemId: string,
    expiresMinutes: string | number,
    opts: { maxViews?: number; passcode?: string; fields?: string[] } = {}
  ) =>
    request<{ ok: boolean; url: string; expiresAt: string; maxViews?: number; hasPasscode?: boolean }>("/api/vault/share", {
      method: "POST",
      body: JSON.stringify({
        itemId,
        expiresMinutes,
        ...(opts.maxViews ? { maxViews: opts.maxViews } : {}),
        ...(opts.passcode ? { passcode: opts.passcode } : {}),
        ...(opts.fields && opts.fields.length ? { fields: opts.fields } : {}),
      }),
    }),
  logout: () => request("/api/auth/logout", { method: "POST" }).catch(() => null),
  devices: async () => {
    const res = await request<{ sessions?: DeviceSession[]; currentSessionId?: string }>("/api/vault/devices");
    return {
      sessions: Array.isArray(res?.sessions) ? res.sessions : [],
      currentSessionId: res?.currentSessionId ?? null,
    };
  },
  revokeDevice: (id: string) =>
    request<{ ok: boolean }>(`/api/vault/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  revokeOtherDevices: () =>
    request<{ ok: boolean; revokedCount: number }>("/api/vault/devices/revoke-others", {
      method: "POST",
      body: "{}",
    }),
  notifications: () =>
    request<{ notifications: Array<{ id: string; type: string; severity: "info" | "warning" | "critical"; title: string; body: string; createdAt: string; read: boolean }>; unreadCount: number }>(
      "/api/vault/notifications?limit=40"
    ),
  markNotificationsRead: () =>
    request<{ ok: boolean }>("/api/vault/notifications", { method: "POST", body: JSON.stringify({ action: "read_all" }) }),
  notificationPrefs: () =>
    request<{ emailConfigured: boolean; emailMasterEnabled: boolean; events: Array<{ type: string; label: string; description: string; inApp: boolean; email: boolean; emailEditable: boolean }> }>(
      "/api/vault/notification-preferences"
    ),
  setNotificationPref: (type: string, inApp: boolean, email: boolean) =>
    request<any>("/api/vault/notification-preferences", {
      method: "PUT",
      body: JSON.stringify({ events: { [type]: { inApp, email } } }),
    }),
  reauth: (pin: string) =>
    request<{ reauthToken: string; expiresInSec: number }>("/api/vault/reauth", {
      method: "POST",
      body: JSON.stringify({ pin }),
    }),
  revealWallet: (id: string, reauthToken: string) =>
    request<{ walletKind: "card" | "bank" | "identity" | "other"; walletDetails: Record<string, string> }>(
      `/api/vault/${encodeURIComponent(id)}/reveal`,
      { method: "POST", headers: { "x-vault-reauth": reauthToken }, body: "{}" }
    ),
  folders: async () => {
    const r = await request<{ folders?: Folder[] }>("/api/vault/folders");
    return Array.isArray(r?.folders) ? r.folders : [];
  },
  createFolder: (name: string, color?: string) =>
    request<{ folder: Folder }>("/api/vault/folders", { method: "POST", body: JSON.stringify({ name, color }) }),
  renameFolder: (id: string, name: string) =>
    request<{ folder: Folder }>(`/api/vault/folders/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteFolder: (id: string) =>
    request<{ ok: boolean; unfiledCount: number }>(`/api/vault/folders/${encodeURIComponent(id)}`, { method: "DELETE" }),
  moveToFolder: (ids: string[], folderId: string | null) =>
    request<{ ok: boolean }>("/api/vault/bulk", { method: "POST", body: JSON.stringify({ action: "move", ids, folderId }) }),
  shareLinks: async () => {
    const r = await request<{ shares?: ShareLink[] }>("/api/vault/shares");
    return Array.isArray(r?.shares) ? r.shares : [];
  },
  revokeShare: (id: string) =>
    request<{ ok: boolean }>(`/api/vault/shares/${encodeURIComponent(id)}`, { method: "DELETE" }),
  verifyBackup: (encryptedBackup: string, passphrase: string) =>
    request<any>("/api/vault/backup/verify", {
      method: "POST",
      body: JSON.stringify({ encryptedBackup, passphrase }),
    }),
  pin: (body: Record<string, unknown>) =>
    request<{ ok: boolean; pinStatus: PinStatus; pinToken?: string }>("/api/vault/pin", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  items: async () => {
    const res = await request<{ items?: VaultItem[] }>("/api/vault");
    return Array.isArray(res?.items) ? res.items : [];
  },
  /** `clientRequestId` makes the create idempotent: a retry returns the existing entry (never a duplicate). */
  createItem: (body: ItemInput, clientRequestId?: string) =>
    request<{ ok: boolean; item?: VaultItem; addedToExistingGroup?: boolean; deduplicated?: boolean }>("/api/vault", {
      method: "POST",
      body: JSON.stringify(clientRequestId ? { ...body, clientRequestId } : body),
    }),
  /** `baseUpdatedAt` enables conflict detection: a stale edit gets 409 SYNC_CONFLICT instead of overwriting. */
  updateItem: (id: string, body: ItemInput, reauthToken?: string, baseUpdatedAt?: string | null) =>
    request<{ ok: boolean; item?: VaultItem }>(`/api/vault/${id}`, {
      method: "PATCH",
      ...(reauthToken ? { headers: { "x-vault-reauth": reauthToken } } : {}),
      body: JSON.stringify(baseUpdatedAt ? { ...body, baseUpdatedAt } : body),
    }),
  deleteItem: (id: string) => request(`/api/vault/${id}`, { method: "DELETE" }),
  toggleCode: (id: string, codeId: string, used: boolean) =>
    request(`/api/vault/${id}/codes`, {
      method: "PATCH",
      body: JSON.stringify({ action: "toggle", codeId, used }),
    }),
  appendCodes: (id: string, codes: string[]) =>
    request(`/api/vault/${id}/codes`, {
      method: "PATCH",
      body: JSON.stringify({ action: "append", codes }),
    }),
};
