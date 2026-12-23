/**
 * Types shared by the desktop main process, preload and renderer.
 * Vault/API types are imported (type-only, erased at build time) from the mobile app so that the desktop client
 * cannot drift from the API contract the server and mobile app already use.
 */
export type {
  Category,
  CustomField,
  DeviceSession,
  EntryType,
  ItemInput,
  PinStatus,
  VaultItem,
  VaultUser,
} from "../../../mobile/src/types";

import type { Category, EntryType } from "../../../mobile/src/types";

/** What the renderer is allowed to see in lists: no passwords, TOTP seeds, notes or hidden custom-field values. */
export interface ListItem {
  id: string;
  entryType: EntryType;
  label: string;
  appName: string;
  domainKey: string;
  url: string;
  username: string | null;
  email: string | null;
  favorite: boolean;
  archived: boolean;
  category: Category;
  tags: string[];
  folderId: string | null;
  authType: "password" | "oauth";
  oauthProvider: string | null;
  hasPassword: boolean;
  hasTotp: boolean;
  hasNotes: boolean;
  hasPasskey: boolean;
  walletSummary: { kind: string; title: string; subtitle: string; last4: string | null } | null;
  customFields: Array<{ id: string; label: string; hidden: boolean; value: string | null }>;
  updatedAt: string;
}

export type SecretField = "password" | "totp" | "notes" | `custom:${number}`;
export type CopyField = SecretField | "username" | "email" | "url";

export type AppPhase = "signed-out" | "locked" | "unlocked";

export interface DesktopConfig {
  theme: "system" | "dark" | "light";
  autoLockMinutes: number;
  lockOnSleep: boolean;
  lockOnMinimize: boolean;
  clipboardClearSeconds: number;
  stepUpMinutes: number;
  minimizeToTray: boolean;
  startMinimized: boolean;
  launchAtLogin: boolean;
  hideFromScreenCapture: boolean;
  globalShortcutEnabled: boolean;
  checkUpdates: boolean;
}

export interface UpdateInfo {
  version: string;
  releaseUrl: string;
  downloadUrl: string | null;
  sizeBytes: number | null;
  notes: string | null;
}

export interface SecurityStatus {
  /** Whether the session may be saved to disk, and why not if it may not. */
  persistence: { available: boolean; backend: string | null; reason: string | null };
  sessionSaved: boolean;
  contentProtection: boolean;
}
