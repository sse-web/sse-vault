export type Category =
  | "personal"
  | "work"
  | "dev"
  | "gaming"
  | "finance"
  | "social"
  | "other";

export type EntryType = "login" | "note" | "card";

export const CATEGORIES: { id: Category; label: string; color: string }[] = [
  { id: "personal", label: "Personal", color: "#f59e0b" },
  { id: "dev", label: "Developer", color: "#06b6d4" },
  { id: "gaming", label: "Gaming", color: "#a855f7" },
  { id: "work", label: "Work", color: "#3b82f6" },
  { id: "social", label: "Social", color: "#ec4899" },
  { id: "finance", label: "Finance", color: "#10b981" },
  { id: "other", label: "Other", color: "#71717a" },
];

export const OAUTH_PROVIDER_PRESETS: Array<{ name: string; domain: string }> = [
  { name: "Google", domain: "google.com" },
  { name: "GitHub", domain: "github.com" },
  { name: "Discord", domain: "discord.com" },
  { name: "Microsoft", domain: "microsoft.com" },
  { name: "Apple", domain: "apple.com" },
  { name: "SSE Accounts", domain: "sse-account.vercel.app" },
];

export interface SecurityCode {
  id: string;
  code: string | null;
  masked: string;
  length: number;
  used: boolean;
  usedAt: string | null;
  locked: boolean;
}

export interface CustomField {
  id: string;
  label: string;
  value: string;
  hidden: boolean;
}

export interface CardDetails {
  cardholderName: string;
  cardNumber: string;
  expiry: string;
  cvv: string;
  billingZip: string;
}

export interface PasswordHistoryItem {
  password: string | null;
  changedAt: string;
  locked: boolean;
}

export interface VaultItem {
  id: string;
  entryType: EntryType;
  domainKey: string;
  appName: string;
  label: string;
  url: string;
  authType: "password" | "oauth";
  oauthProvider: string | null;
  oauthProviderDomain: string | null;
  oauthLinkedItemId: string | null;
  category: Category;
  hasPasskey: boolean;
  email: string | null;
  username: string | null;
  password: string | null;
  totpSecret: string | null;
  securityCodes: SecurityCode[];
  customFields: CustomField[];
  /** Null when the server withheld sensitive wallet fields (the app opts in to masking). */
  cardDetails: CardDetails | null;
  /**
   * Phase 3 fields. Optional because entries cached by older app versions
   * (offline cache) do not have them.
   */
  walletKind?: "card" | "bank" | "identity" | "other" | null;
  walletDetails?: Record<string, string> | null;
  walletSummary?: { kind: "card" | "bank" | "identity" | "other"; title: string; subtitle: string; last4: string | null } | null;
  walletMasked?: boolean;
  tags?: string[];
  folderId?: string | null;
  noteFormat?: "plain" | "markdown";
  passwordHistory: PasswordHistoryItem[];
  notes: string | null;
  favorite: boolean;
  decryptionStatus:
    | "ok"
    | "recovered_db_hex"
    | "recovered_legacy_env"
    | "locked";
  deletedAt?: string | null;
  /** Set when archived: hidden from daily views but kept in the vault. */
  archivedAt?: string | null;
  updatedAt: string;
}

export interface Folder {
  id: string;
  name: string;
  color: string;
  itemCount: number;
}

export interface ShareLink {
  id: string;
  itemId: string;
  status: "active" | "expired" | "revoked" | "exhausted";
  createdAt: string;
  expiresAt: string;
  maxViews: number;
  viewCount: number;
  viewsLeft: number;
  hasPasscode: boolean;
  lastAccessedAt: string | null;
}

export interface TrashedItem extends VaultItem {
  daysRemaining: number;
}

export interface ActivityEvent {
  id: string;
  event: string;
  label: string;
  client: "web" | "native";
  userAgent: string | null;
  createdAt: string;
}

export interface PinStatus {
  hasPin: boolean;
  unlocked: boolean;
  autoLockMinutes: number;
  failedAttempts: number;
  lockedUntil: string | null;
  hasSecurityQuestions?: boolean;
  securityQuestions?: string[];
  canResetPin?: boolean;
  emailAlertsConfigured?: boolean;
  emailAlertsEnabled?: boolean;
}

export interface VaultUser {
  userId: string;
  name: string;
  username: string | null;
  email: string;
  image: string | null;
  sseRole: string;
  /** Opaque id of this device's session in the server-side session registry. */
  sessionId?: string;
}

export interface DeviceSession {
  id: string;
  current: boolean;
  status: "active" | "revoked" | "expired";
  client: "web" | "native" | "desktop";
  platform: string;
  deviceType: "mobile" | "tablet" | "desktop" | "unknown";
  deviceName: string;
  browser: string | null;
  appVersion: string | null;
  ipHint: string | null;
  createdAt: string;
  createdApproximate: boolean;
  lastActiveAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface ItemInput {
  entryType?: EntryType;
  label?: string;
  url?: string;
  expectedDomain?: string;
  authType?: "password" | "oauth";
  oauthProvider?: string;
  oauthProviderDomain?: string;
  oauthLinkedItemId?: string;
  category?: Category;
  hasPasskey?: boolean;
  email?: string;
  username?: string;
  password?: string;
  totpSecret?: string;
  customFields?: CustomField[];
  cardDetails?: CardDetails | null;
  /** Wallet records: kind + full details (changing them needs PIN re-authentication). */
  walletKind?: "card" | "bank" | "identity" | "other";
  walletDetails?: Record<string, string>;
  tags?: string[];
  folderId?: string | null;
  noteFormat?: "plain" | "markdown";
  notes?: string;
  favorite?: boolean;
  archived?: boolean;
  securityCodesMode?: "keep" | "append" | "replace";
  securityCodes?: string[];
  /** Phase 4: updatedAt this edit was based on (server answers 409 SYNC_CONFLICT if the entry moved on). */
  baseUpdatedAt?: string;
  /** Phase 4: idempotency token for creates, so a retried request cannot duplicate the entry. */
  clientRequestId?: string;
}
