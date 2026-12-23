import type { ControllerEvent, PublicState } from "./controller";
import type { CopyField, DesktopConfig, DeviceSession, ListItem, SecurityStatus, UpdateInfo } from "./types";

/**
 * The ONLY surface the renderer can reach the main process through. There is deliberately no generic
 * "fetch this URL" or "read this file" call, and no call that returns a session or PIN-unlock token.
 */
export const CH = {
  state: "app:state",
  securityStatus: "app:security-status",
  signIn: "auth:sign-in",
  cancelSignIn: "auth:cancel-sign-in",
  unlock: "auth:unlock",
  lock: "auth:lock",
  signOut: "auth:sign-out",
  list: "vault:list",
  get: "vault:get",
  reveal: "vault:reveal",
  copy: "vault:copy",
  totp: "vault:totp",
  openUrl: "vault:open-url",
  create: "vault:create",
  update: "vault:update",
  trash: "vault:trash",
  archive: "vault:archive",
  refresh: "vault:refresh",
  stepUp: "security:step-up",
  stepUpFresh: "security:step-up-fresh",
  exportSave: "export:save",
  devices: "devices:list",
  revokeDevice: "devices:revoke",
  revokeOthers: "devices:revoke-others",
  updateConfig: "config:update",
  checkUpdate: "update:check",
  openUpdate: "update:open",
  activity: "ui:activity", // renderer -> main, fire and forget
  event: "event", // main -> renderer
  command: "command", // main -> renderer (menu / tray / shortcut)
} as const;

export type UiCommand = "new-entry" | "find" | "settings" | "copy-password" | "copy-username" | "copy-totp" | "open-website" | "lock";

export interface IpcOk<T> { ok: true; data: T }
export interface IpcErr { ok: false; error: { code: string; message: string; status?: number } }
export type IpcResult<T> = IpcOk<T> | IpcErr;

export interface SseDesktopApi {
  getState(): Promise<IpcResult<PublicState>>;
  securityStatus(): Promise<IpcResult<SecurityStatus & { appVersion: string; platform: string }>>;
  signIn(): Promise<IpcResult<null>>;
  cancelSignIn(): Promise<IpcResult<null>>;
  unlock(pin: string): Promise<IpcResult<null>>;
  lock(): Promise<IpcResult<null>>;
  signOut(): Promise<IpcResult<null>>;
  list(query: string, includeArchived: boolean): Promise<IpcResult<ListItem[]>>;
  get(id: string): Promise<IpcResult<ListItem>>;
  reveal(id: string, field: CopyField): Promise<IpcResult<string>>;
  copy(id: string, field: CopyField): Promise<IpcResult<{ expiresAt: number; seconds: number }>>;
  totp(id: string): Promise<IpcResult<{ code: string; remainingSec: number; period: number } | null>>;
  openUrl(id: string): Promise<IpcResult<null>>;
  create(input: unknown): Promise<IpcResult<ListItem>>;
  update(id: string, input: unknown): Promise<IpcResult<ListItem>>;
  trash(id: string): Promise<IpcResult<null>>;
  archive(id: string, archived: boolean): Promise<IpcResult<null>>;
  refresh(): Promise<IpcResult<null>>;
  stepUp(pin: string): Promise<IpcResult<null>>;
  stepUpFresh(): Promise<IpcResult<boolean>>;
  exportSave(kind: "encrypted" | "json" | "csv", passphrase?: string): Promise<IpcResult<{ saved: boolean; path: string | null }>>;
  devices(): Promise<IpcResult<{ sessions: DeviceSession[]; currentSessionId: string | null }>>;
  revokeDevice(id: string): Promise<IpcResult<{ signedOut: boolean }>>;
  revokeOthers(): Promise<IpcResult<number>>;
  updateConfig(patch: Partial<DesktopConfig>): Promise<IpcResult<DesktopConfig>>;
  checkUpdate(): Promise<IpcResult<UpdateInfo | null>>;
  openUpdate(download: boolean): Promise<IpcResult<null>>;
  activity(): void;
  onEvent(cb: (e: ControllerEvent) => void): () => void;
  onCommand(cb: (c: UiCommand) => void): () => void;
}

declare global {
  interface Window {
    sse: SseDesktopApi;
  }
}
