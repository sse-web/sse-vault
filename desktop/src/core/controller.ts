import type { AppPhase, CopyField, DeviceSession, DesktopConfig, ListItem, PinStatus, SecretField, UpdateInfo, VaultItem, VaultUser } from "./types";
import { ApiError, type VaultApiClient } from "./api-client";
import type { SessionStore } from "./session-store";
import type { VaultStore } from "./vault-store";
import type { ClipboardGuard } from "./clipboard-guard";
import type { AutoLockTimer } from "./autolock";
import type { StepUpGate } from "./stepup";
import type { LoopbackHandle } from "./oauth-loopback";
import { buildLoginUrl, newState } from "./oauth-loopback";
import { isWeakening, mergeConfig } from "./config";
import { isSafeExternalUrl, normalizeEntryUrl, deviceLabel, platformId } from "./security-policy";
import { parseCopyField, parseId, parseItemInput, parsePin } from "./validators";
import { checkForUpdate } from "./update-check";

export type ControllerErrorCode = "NOT_UNLOCKED" | "STEP_UP_REQUIRED" | "CONFLICT" | "NOT_FOUND" | "NO_PIN" | "BAD_REQUEST" | "SIGN_IN_FAILED";

export class ControllerError extends Error {
  constructor(public code: ControllerErrorCode, message: string) {
    super(message);
  }
}

export type LockReason = "manual" | "inactivity" | "sleep" | "minimize" | "server" | "quit";

export type ControllerEvent =
  | { type: "state"; state: PublicState }
  | { type: "locked"; reason: LockReason }
  | { type: "session-ended" }
  | { type: "vault-changed" }
  | { type: "clipboard"; active: boolean; expiresAt: number | null }
  | { type: "update"; info: UpdateInfo };

export interface PublicState {
  phase: AppPhase;
  user: Pick<VaultUser, "name" | "email" | "image"> | null;
  /** The account has no vault PIN yet: it must be created in the web or mobile app first. */
  needsPinSetup: boolean;
  /** Could not reach the server when starting. */
  offline: boolean;
  sessionPersisted: boolean;
  config: DesktopConfig;
}

export interface ControllerDeps {
  api: VaultApiClient;
  sessions: SessionStore;
  vault: VaultStore;
  clipboard: ClipboardGuard;
  autolock: AutoLockTimer;
  stepUp: StepUpGate;
  getConfig(): DesktopConfig;
  saveConfig(c: DesktopConfig): void;
  openExternal(url: string): Promise<void>;
  startLoopback(state: string): Promise<LoopbackHandle>;
  host: { hostname: string; nodePlatform: string; arch: string; appVersion: string };
  emit(e: ControllerEvent): void;
  newRequestId(): string;
  now?(): number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * All application logic that touches secrets lives here, in the main process. The renderer asks, this decides.
 * The invariants (each one has a test):
 *   - nothing vault-related is returned unless the phase is "unlocked";
 *   - lock wipes: decrypted vault, PIN-unlock token, step-up state, and our clipboard contents;
 *   - a 401 from the server ends the session everywhere (memory + disk);
 *   - sign-out revokes the session on the server before forgetting it locally;
 *   - weakening a security setting and other sensitive actions need a recent PIN confirmation.
 */
export class DesktopController {
  private phase: AppPhase = "signed-out";
  private user: VaultUser | null = null;
  private pinStatus: PinStatus | null = null;
  private offline = false;
  private signInHandle: LoopbackHandle | null = null;
  private lastUpdate: UpdateInfo | null = null;
  private readonly now: () => number;

  constructor(private readonly d: ControllerDeps) {
    this.now = d.now ?? Date.now;
    d.api.handlers.onUnauthorized = () => void this.endSession(true);
    d.api.handlers.onLocked = () => this.lock("server");
  }

  // ------------------------------------------------------------------ state
  state(): PublicState {
    return {
      phase: this.phase,
      user: this.user ? { name: this.user.name, email: this.user.email, image: this.user.image } : null,
      needsPinSetup: Boolean(this.pinStatus && !this.pinStatus.hasPin),
      offline: this.offline,
      sessionPersisted: this.d.sessions.exists(),
      config: this.d.getConfig(),
    };
  }
  private publish() {
    this.d.emit({ type: "state", state: this.state() });
  }
  get currentPhase() {
    return this.phase;
  }
  private requireUnlocked() {
    if (this.phase !== "unlocked") throw new ControllerError("NOT_UNLOCKED", "The vault is locked.");
  }

  // ---------------------------------------------------------- start-up / sign-in
  /** App launch: restore a saved session if there is one. The vault always starts LOCKED. */
  async init(): Promise<void> {
    const token = this.d.sessions.load(this.d.api.baseUrl);
    if (!token) return this.publish();
    this.d.api.setSession(token);
    try {
      const me = await this.d.api.me();
      if (!me.authenticated || !me.user) return await this.endSession(false);
      this.user = me.user;
      this.pinStatus = me.pinStatus;
      this.offline = false;
      this.phase = "locked";
    } catch {
      // A 401 already ended the session through the API handler (saved token deleted): nothing more to do.
      if (!this.d.api.hasSession()) return this.publish();
      // Network or server trouble: keep the saved session, stay locked, let the user retry. Never guess "signed in".
      this.offline = true;
      this.phase = "locked";
    }
    this.publish();
  }

  async signIn(): Promise<void> {
    if (this.signInHandle) throw new ControllerError("SIGN_IN_FAILED", "Sign-in is already in progress.");
    const state = newState();
    let handle: LoopbackHandle;
    try {
      handle = await this.d.startLoopback(state);
    } catch {
      throw new ControllerError("SIGN_IN_FAILED", "Could not start the local sign-in listener.");
    }
    this.signInHandle = handle;
    try {
      const url = buildLoginUrl({
        apiBase: this.d.api.baseUrl,
        port: handle.port,
        state,
        deviceName: deviceLabel(this.d.host.hostname, this.d.host.nodePlatform),
        platform: platformId(this.d.host.nodePlatform),
        appVersion: this.d.host.appVersion,
      });
      if (!isSafeExternalUrl(url, this.d.api.baseUrl)) throw new Error("unsafe login url");
      await this.d.openExternal(url);
      const token = await handle.result;
      this.d.api.setSession(token);
      const me = await this.d.api.me();
      if (!me.authenticated || !me.user) throw new Error("not authenticated");
      this.user = me.user;
      this.pinStatus = me.pinStatus;
      this.offline = false;
      this.d.sessions.save(token, this.d.api.baseUrl); // false (memory only) if the OS cannot protect it
      this.phase = "locked";
      this.publish();
    } catch (e) {
      this.d.api.setSession(null);
      if (e instanceof ControllerError) throw e;
      throw new ControllerError("SIGN_IN_FAILED", e instanceof Error && /timed out|cancelled/i.test(e.message) ? e.message : "Sign-in did not complete. Please try again.");
    } finally {
      this.signInHandle = null;
    }
  }

  cancelSignIn() {
    this.signInHandle?.cancel();
  }

  // ------------------------------------------------------------------ lock / unlock
  async unlock(pinRaw: unknown): Promise<void> {
    const pin = parsePin(pinRaw);
    if (this.phase === "unlocked") return;
    if (this.phase !== "locked") throw new ControllerError("NOT_UNLOCKED", "Sign in first.");
    if (this.pinStatus && !this.pinStatus.hasPin) throw new ControllerError("NO_PIN", "Create your vault PIN in the SSE Vault web or mobile app first.");
    const res = await this.d.api.pinVerify(pin); // wrong PIN -> ApiError with the server's message / lockout info
    this.d.api.setPinToken(res.pinToken ?? null);
    if (!res.pinToken) throw new ControllerError("BAD_REQUEST", "The server did not return an unlock token.");
    this.pinStatus = res.pinStatus ?? this.pinStatus;
    try {
      this.d.vault.replaceAll(await this.d.api.items());
    } catch (e) {
      this.wipeSecrets();
      throw e;
    }
    this.offline = false;
    this.phase = "unlocked";
    // Never stay unlocked longer than the server's own unlock window.
    const cfg = this.d.getConfig();
    const serverMin = this.pinStatus?.autoLockMinutes && this.pinStatus.autoLockMinutes > 0 ? this.pinStatus.autoLockMinutes : cfg.autoLockMinutes;
    this.d.autolock.start(Math.min(cfg.autoLockMinutes, serverMin));
    this.publish();
    this.d.emit({ type: "vault-changed" });
  }

  lock(reason: LockReason = "manual") {
    if (this.phase !== "unlocked") return;
    void this.d.api.pinLock(); // tell the server too (best effort; headers are built before the PIN token is dropped)
    this.wipeSecrets();
    this.phase = "locked";
    this.d.emit({ type: "locked", reason });
    this.publish();
    this.d.emit({ type: "vault-changed" });
  }

  /** Everything decrypted or derived from the PIN is dropped. The saved session stays so only the PIN is needed again. */
  private wipeSecrets() {
    this.d.autolock.stop();
    this.d.vault.clear();
    this.d.clipboard.clearNow();
    this.d.stepUp.reset();
    this.d.api.setPinToken(null);
  }

  async signOut(): Promise<void> {
    this.cancelSignIn();
    this.wipeSecrets();
    if (this.d.api.hasSession()) await this.d.api.logout(); // revoke on the server first (never throws)
    await this.endSession(false);
  }

  /** The server rejected our session (revoked from another device, expired) or the user signed out. */
  private async endSession(notify: boolean): Promise<void> {
    const wasSignedIn = this.phase !== "signed-out";
    this.wipeSecrets();
    this.d.api.setSession(null);
    this.d.sessions.clear();
    this.user = null;
    this.pinStatus = null;
    this.phase = "signed-out";
    if (notify && wasSignedIn) this.d.emit({ type: "session-ended" });
    this.publish();
    this.d.emit({ type: "vault-changed" });
  }

  noteActivity() {
    if (this.phase === "unlocked") this.d.autolock.activity();
  }
  onSystemSleepOrLock() {
    if (this.d.getConfig().lockOnSleep) this.lock("sleep");
  }
  onMinimize() {
    if (this.d.getConfig().lockOnMinimize) this.lock("minimize");
  }

  // ------------------------------------------------------------------ reading
  list(query: unknown = "", includeArchived = false): ListItem[] {
    this.requireUnlocked();
    return this.d.vault.list(typeof query === "string" ? query.slice(0, 200) : "", { includeArchived });
  }
  get(idRaw: unknown): ListItem {
    this.requireUnlocked();
    const item = this.d.vault.get(parseId(idRaw));
    if (!item) throw new ControllerError("NOT_FOUND", "Entry not found.");
    return item;
  }
  /** Releases ONE secret to the renderer (user pressed "show"). The renderer hides it again after a short time. */
  reveal(idRaw: unknown, fieldRaw: unknown): string {
    this.requireUnlocked();
    const v = this.d.vault.secret(parseId(idRaw), parseCopyField(fieldRaw), this.now());
    if (v === null) throw new ControllerError("NOT_FOUND", "Nothing to show.");
    return v;
  }
  totp(idRaw: unknown) {
    this.requireUnlocked();
    return this.d.vault.totp(parseId(idRaw), this.now());
  }
  copy(idRaw: unknown, fieldRaw: unknown): { expiresAt: number; seconds: number } {
    this.requireUnlocked();
    const field: CopyField = parseCopyField(fieldRaw);
    const v = this.d.vault.secret(parseId(idRaw), field, this.now());
    if (v === null) throw new ControllerError("NOT_FOUND", "Nothing to copy.");
    const seconds = this.d.getConfig().clipboardClearSeconds;
    return { ...this.d.clipboard.copy(v, seconds), seconds };
  }
  async openEntryUrl(idRaw: unknown): Promise<void> {
    this.requireUnlocked();
    const item = this.d.vault.raw(parseId(idRaw));
    const url = item ? normalizeEntryUrl(item.url) : null;
    if (!url) throw new ControllerError("BAD_REQUEST", "This entry has no valid website address.");
    await this.d.openExternal(url);
  }

  async refresh(): Promise<void> {
    this.requireUnlocked();
    this.d.vault.replaceAll(await this.d.api.items());
    this.d.emit({ type: "vault-changed" });
  }

  // ------------------------------------------------------------------ writing
  async create(raw: unknown): Promise<ListItem> {
    this.requireUnlocked();
    const input = parseItemInput(raw, "create");
    const res = await this.d.api.createItem(input, this.d.newRequestId());
    if (!res.item) throw new ControllerError("BAD_REQUEST", "The server did not return the new entry.");
    this.d.vault.upsert(res.item);
    this.d.emit({ type: "vault-changed" });
    return this.get(res.item.id);
  }

  async update(idRaw: unknown, raw: unknown): Promise<ListItem> {
    this.requireUnlocked();
    const id = parseId(idRaw);
    const existing = this.d.vault.raw(id);
    if (!existing) throw new ControllerError("NOT_FOUND", "Entry not found.");
    const input = parseItemInput(raw, "update");
    try {
      const res = await this.d.api.updateItem(id, input, existing.updatedAt ?? null);
      if (res.item) this.d.vault.upsert(res.item);
      else await this.refresh();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.data?.code === "SYNC_CONFLICT") {
        if (e.data.item) this.d.vault.upsert(e.data.item as VaultItem); // show the newer version, keep the user's edit in the form
        this.d.emit({ type: "vault-changed" });
        throw new ControllerError("CONFLICT", "This entry was changed on another device. The latest version is shown; apply your edit again.");
      }
      throw e;
    }
    this.d.emit({ type: "vault-changed" });
    return this.get(id);
  }

  async trash(idRaw: unknown): Promise<void> {
    this.requireUnlocked();
    const id = parseId(idRaw);
    await this.d.api.trashItem(id);
    this.d.vault.remove(id);
    this.d.emit({ type: "vault-changed" });
  }

  async setArchived(idRaw: unknown, archived: boolean): Promise<void> {
    this.requireUnlocked();
    const id = parseId(idRaw);
    await this.d.api.bulk(archived ? "archive" : "unarchive", [id]);
    await this.refresh();
  }

  // ------------------------------------------------------------------ step-up
  stepUpFresh(): boolean {
    return this.d.stepUp.isFresh(this.d.getConfig().stepUpMinutes * 60_000);
  }
  private requireStepUp() {
    if (!this.stepUpFresh()) throw new ControllerError("STEP_UP_REQUIRED", "Confirm your vault PIN to continue.");
  }
  /** Checks the PIN with the server's re-auth endpoint; success opens a short window for sensitive actions. */
  async stepUp(pinRaw: unknown): Promise<void> {
    this.requireUnlocked();
    const r = await this.d.api.reauth(parsePin(pinRaw));
    this.d.stepUp.record(r.reauthToken, r.expiresInSec);
  }

  // ------------------------------------------------------------------ sensitive actions
  async exportVault(kind: "encrypted" | "json" | "csv", passphrase?: unknown): Promise<string> {
    this.requireUnlocked();
    this.requireStepUp();
    if (kind === "encrypted") {
      if (typeof passphrase !== "string" || passphrase.length < 12 || passphrase.length > 256) {
        throw new ControllerError("BAD_REQUEST", "Use a passphrase of at least 12 characters.");
      }
      return this.d.api.exportEncrypted(passphrase);
    }
    return this.d.api.exportText(kind);
  }

  async devices(): Promise<{ sessions: DeviceSession[]; currentSessionId: string | null }> {
    this.requireUnlocked();
    return this.d.api.devices();
  }
  async revokeDevice(idRaw: unknown): Promise<{ signedOut: boolean }> {
    this.requireUnlocked();
    const id = parseId(idRaw);
    this.requireStepUp();
    const { currentSessionId } = await this.d.api.devices();
    if (id === currentSessionId) {
      await this.signOut();
      return { signedOut: true };
    }
    await this.d.api.revokeDevice(id);
    return { signedOut: false };
  }
  async revokeOtherDevices(): Promise<number> {
    this.requireUnlocked();
    this.requireStepUp();
    return (await this.d.api.revokeOtherDevices()).revokedCount ?? 0;
  }

  // ------------------------------------------------------------------ settings
  updateConfig(patch: unknown): DesktopConfig {
    const before = this.d.getConfig();
    const after = mergeConfig(before, patch);
    if (isWeakening(before, after)) {
      this.requireUnlocked(); // weaker protection can only be chosen from inside an unlocked vault...
      this.requireStepUp(); // ...with a fresh PIN confirmation
    }
    this.d.saveConfig(after);
    if (this.phase === "unlocked" && after.autoLockMinutes !== before.autoLockMinutes) {
      const serverMin = this.pinStatus?.autoLockMinutes && this.pinStatus.autoLockMinutes > 0 ? this.pinStatus.autoLockMinutes : after.autoLockMinutes;
      this.d.autolock.setMinutes(Math.min(after.autoLockMinutes, serverMin));
    }
    this.publish();
    return after;
  }

  // ------------------------------------------------------------------ updates
  async checkForUpdates(): Promise<UpdateInfo | null> {
    if (!this.d.getConfig().checkUpdates) return null;
    const info = await checkForUpdate({
      fetchImpl: this.d.fetchImpl,
      apiBase: this.d.api.baseUrl,
      currentVersion: this.d.host.appVersion,
      platform: this.d.host.nodePlatform,
      arch: this.d.host.arch,
    });
    if (info && info.version !== this.lastUpdate?.version) {
      this.lastUpdate = info;
      this.d.emit({ type: "update", info });
    }
    return info;
  }
  async openUpdate(download: boolean): Promise<void> {
    const u = this.lastUpdate;
    const url = u ? (download && u.downloadUrl ? u.downloadUrl : u.releaseUrl) : null;
    if (!url || !isSafeExternalUrl(url, this.d.api.baseUrl)) throw new ControllerError("BAD_REQUEST", "No update to open.");
    await this.d.openExternal(url);
  }

  /** On quit: leave nothing on the clipboard and nothing decrypted in memory. */
  shutdown() {
    this.cancelSignIn();
    this.wipeSecrets();
  }
}

export type { SecretField };
