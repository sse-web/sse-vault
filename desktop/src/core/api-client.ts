import type { DeviceSession, ItemInput, PinStatus, VaultItem, VaultUser } from "./types";
import { isAllowedApiBase } from "./security-policy";

/**
 * Endpoints where 401/423 mean "wrong PIN" / "too many attempts", NOT "your session ended".
 * (The server answers 401 for a wrong PIN on both; treating that as a dead session would sign the user out.)
 */
const PIN_CHECK_PATHS = new Set(["/api/vault/pin", "/api/vault/reauth"]);

export class ApiError extends Error {
  constructor(message: string, public status: number, public data: any = null) {
    super(message);
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  appVersion: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowInsecureLocal?: boolean;
}

export interface ApiHandlers {
  /** The server says the session is gone (revoked, expired). */
  onUnauthorized?: () => void;
  /** The server says the vault is locked (PIN unlock expired or too many attempts). */
  onLocked?: () => void;
}

/**
 * Thin client for the EXISTING SSE Vault API: same routes, same headers as the mobile app.
 * Runs in the Electron MAIN process only. The session token and PIN-unlock token never reach the renderer.
 */
export class VaultApiClient {
  private session: string | null = null;
  private pinToken: string | null = null;
  readonly handlers: ApiHandlers = {};
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ApiClientOptions) {
    if (!isAllowedApiBase(opts.baseUrl, opts.allowInsecureLocal)) throw new Error("Vault server URL must use https://");
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get baseUrl() {
    return this.opts.baseUrl;
  }
  setSession(token: string | null) {
    this.session = token;
    if (!token) this.pinToken = null;
  }
  setPinToken(token: string | null) {
    this.pinToken = token;
  }
  hasSession() {
    return this.session !== null;
  }
  hasPinToken() {
    return this.pinToken !== null;
  }

  async request<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; raw?: boolean } = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: init.raw ? "*/*" : "application/json",
      // The same marker the mobile apps send: it makes the server return a PIN-unlock token instead of a cookie.
      "x-sse-client": "native",
      "x-sse-app-version": this.opts.appVersion,
      // Ask the server to withhold wallet secrets until PIN re-authentication.
      "x-vault-wallet-masked": "1",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    };
    if (this.session) headers.Authorization = `Bearer ${this.session}`;
    if (this.pinToken) headers["x-vault-pin-token"] = this.pinToken;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 20_000);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
        method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        // Never follow redirects: they could carry the Authorization header to another host.
        redirect: "manual",
        signal: ctrl.signal,
      });
    } catch {
      throw new ApiError("No connection to the vault server. Check your internet and try again.", 0, null);
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) throw new ApiError("Unexpected redirect from the vault server.", 502, null);

    if (init.raw && res.ok) return (await res.text()) as unknown as T;
    const data = await res.json().catch(() => null);

    if (res.status === 401 && !PIN_CHECK_PATHS.has(path)) this.handlers.onUnauthorized?.();
    if (res.status === 423 && !PIN_CHECK_PATHS.has(path)) this.handlers.onLocked?.();
    if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data);
    return data as T;
  }

  // ---- account / session ----
  me = () => this.request<{ authenticated: boolean; user: VaultUser | null; pinStatus: PinStatus | null }>("/api/me");
  logout = () => this.request("/api/auth/logout", { method: "POST", body: {} }).catch(() => null);

  // ---- PIN ----
  pinVerify = (pin: string) => this.request<{ ok: boolean; pinStatus: PinStatus; pinToken?: string }>("/api/vault/pin", { body: { action: "verify", pin } });
  pinLock = () => this.request("/api/vault/pin", { body: { action: "lock" } }).catch(() => null);
  reauth = (pin: string) => this.request<{ reauthToken: string; expiresInSec: number }>("/api/vault/reauth", { body: { pin } });

  // ---- vault ----
  async items(): Promise<VaultItem[]> {
    const r = await this.request<{ items?: VaultItem[] }>("/api/vault");
    return Array.isArray(r?.items) ? r.items : [];
  }
  createItem = (body: ItemInput, clientRequestId: string) =>
    this.request<{ ok: boolean; item?: VaultItem; deduplicated?: boolean }>("/api/vault", { body: { ...body, clientRequestId } });
  updateItem = (id: string, body: ItemInput, baseUpdatedAt: string | null, reauthToken?: string) =>
    this.request<{ ok: boolean; item?: VaultItem }>(`/api/vault/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: baseUpdatedAt ? { ...body, baseUpdatedAt } : body,
      headers: reauthToken ? { "x-vault-reauth": reauthToken } : undefined,
    });
  /** Moves to the 30-day Trash (the server keeps it restorable). */
  trashItem = (id: string) => this.request(`/api/vault/${encodeURIComponent(id)}`, { method: "DELETE" });
  bulk = (action: "archive" | "unarchive" | "restore", ids: string[]) =>
    this.request<{ ok: boolean; updatedCount: number }>("/api/vault/bulk", { body: { action, ids } });
  exportText = (format: "json" | "csv") => this.request<string>(`/api/vault/export?format=${format}`, { raw: true });
  /** Passphrase-protected export (same endpoint the mobile app uses). */
  exportEncrypted = (passphrase: string) => this.request<string>("/api/vault/export", { body: { passphrase }, raw: true });

  // ---- devices ----
  async devices() {
    const r = await this.request<{ sessions?: DeviceSession[]; currentSessionId?: string }>("/api/vault/devices");
    return { sessions: Array.isArray(r?.sessions) ? r.sessions : [], currentSessionId: r?.currentSessionId ?? null };
  }
  revokeDevice = (id: string) => this.request<{ ok: boolean }>(`/api/vault/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
  revokeOtherDevices = () => this.request<{ ok: boolean; revokedCount: number }>("/api/vault/devices/revoke-others", { body: {} });
}
