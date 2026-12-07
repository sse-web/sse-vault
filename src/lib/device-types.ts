import type {
  DeviceClient,
  DevicePlatform,
  DeviceType,
} from "./device-info";

export type DeviceSessionStatus = "active" | "revoked" | "expired";
export type DeviceRevokeReason =
  | "user"
  | "user_all_others"
  | "logout"
  | "replaced"
  | "limit"
  | "admin";

/** Public (client-facing) view of a registered session. Never contains tokens. */
export interface DeviceSessionDTO {
  /** Opaque public id (NOT the session secret). Safe to send to other sessions. */
  id: string;
  current: boolean;
  status: DeviceSessionStatus;
  client: DeviceClient;
  platform: DevicePlatform;
  deviceType: DeviceType;
  deviceName: string;
  browser: string | null;
  appVersion: string | null;
  /** Coarse network hint (IPv4 /24 or IPv6 /48), or null. */
  ipHint: string | null;
  createdAt: string;
  /** True for sessions adopted from before the registry existed. */
  createdApproximate: boolean;
  lastActiveAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: DeviceRevokeReason | null;
}

export interface SecurityOverviewDTO {
  generatedAt: string;
  account: {
    hasPin: boolean;
    autoLockMinutes: number;
    webAuthnCount: number;
    hasSecurityQuestions: boolean;
    emailAlertsEnabled: boolean;
    emailAlertsConfigured: boolean;
  };
  sessions: {
    activeCount: number;
    otherActiveCount: number;
    staleOtherCount: number;
    lastSignInAt: string | null;
  } | null;
  backup: { lastEncryptedBackupAt: string | null };
  breach: StoredBreachSummaryDTO | null;
  activity: SecurityActivityDTO[];
}

export interface StoredBreachSummaryDTO {
  checkedAt: string;
  checkedCount: number;
  /** Entries whose password hash was found; never contains passwords. */
  compromised: Array<{ id: string; count: number }>;
  /** Entries that could not be checked (network/HIBP error). */
  uncheckedCount: number;
  status: "complete" | "partial";
}

export interface SecurityActivityDTO {
  id: string;
  kind: "activity" | "session";
  event: string;
  label: string;
  client: "web" | "native" | "desktop";
  createdAt: string;
}
