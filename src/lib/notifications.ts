/**
 * Security notifications.
 *
 * Channels
 *  - in-app: stored in `vault_notifications` (90-day TTL), shown on web + mobile.
 *  - email: optional; sent through the existing SSE Accounts email API only when
 *    it is configured (SSE_EMAIL_CLIENT_ID/SECRET), the user's master email
 *    switch (`emailAlertsEnabled`, already in Settings) is on, and the
 *    per-event preference allows it.
 *
 * Guarantees
 *  - Never contains vault contents: no entry names, URLs, usernames, passwords,
 *    counts of specific items. Only event kind, device label and time.
 *  - De-duplicated: every notification carries a `dedupeKey`; a unique index on
 *    (userId, dedupeKey) makes a repeat a no-op, even across serverless instances.
 *  - notify() never throws: a notification problem must not break the action
 *    that triggered it.
 */

import { z } from "zod";
import type { Collection, Document } from "mongodb";
import { getAppBaseUrl } from "./auth";
import { isSseEmailConfigured, sendVaultEmail } from "./sse-email";

export const NOTIFICATION_TYPES = [
  "new_device_signin",
  "session_revoked",
  "sessions_revoked_all",
  "pin_changed",
  "pin_reset",
  "suspicious_activity",
  "passkey_added",
  "passkey_removed",
  "backup_exported",
  "breach_found",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export type NotificationSeverity = "info" | "warning" | "critical";

export interface ChannelPref {
  inApp: boolean;
  email: boolean;
}
export type NotificationPrefs = Record<NotificationType, ChannelPref>;

/**
 * Events whose email is ALREADY sent by the existing PIN/export code paths are
 * in-app only here, so nobody gets two emails for one event.
 */
export const EMAIL_SENT_ELSEWHERE: ReadonlySet<NotificationType> = new Set([
  "pin_changed",
  "pin_reset",
  "backup_exported",
]);

export const DEFAULT_PREFS: NotificationPrefs = {
  new_device_signin: { inApp: true, email: true },
  session_revoked: { inApp: true, email: false },
  sessions_revoked_all: { inApp: true, email: true },
  pin_changed: { inApp: true, email: false },
  pin_reset: { inApp: true, email: false },
  suspicious_activity: { inApp: true, email: true },
  passkey_added: { inApp: true, email: true },
  passkey_removed: { inApp: true, email: true },
  backup_exported: { inApp: true, email: false },
  breach_found: { inApp: true, email: true },
};

export const EVENT_META: Record<
  NotificationType,
  { label: string; description: string; severity: NotificationSeverity; emailManagedHere: boolean }
> = {
  new_device_signin: { label: "New device sign-in", description: "A browser or app you have not used before signed in.", severity: "warning", emailManagedHere: true },
  session_revoked: { label: "Device signed out", description: "One of your devices was signed out.", severity: "info", emailManagedHere: true },
  sessions_revoked_all: { label: "All other devices signed out", description: "Every other device was signed out at once.", severity: "warning", emailManagedHere: true },
  pin_changed: { label: "Vault PIN changed", description: "Your Vault PIN was changed. (Email for this is controlled by the main email alerts switch.)", severity: "warning", emailManagedHere: false },
  pin_reset: { label: "Vault PIN reset", description: "Your Vault PIN was reset. (Email for this is controlled by the main email alerts switch.)", severity: "warning", emailManagedHere: false },
  suspicious_activity: { label: "Suspicious activity", description: "Repeated failed PIN or re-authentication attempts and similar events.", severity: "critical", emailManagedHere: true },
  passkey_added: { label: "Passkey added", description: "A passkey was registered for unlocking your vault.", severity: "warning", emailManagedHere: true },
  passkey_removed: { label: "Passkey removed", description: "A passkey was removed.", severity: "warning", emailManagedHere: true },
  backup_exported: { label: "Backup exported", description: "An encrypted backup was created. (Email for this is controlled by the main email alerts switch.)", severity: "info", emailManagedHere: false },
  breach_found: { label: "Breached password found", description: "A scheduled or manual breach check found a password in a public breach.", severity: "critical", emailManagedHere: true },
};

const channelSchema = z.object({ inApp: z.boolean(), email: z.boolean() }).strict();
export const prefsUpdateSchema = z
  .object({
    events: z
      .record(z.string(), channelSchema)
      .refine(
        (r) => Object.keys(r).every((k) => (NOTIFICATION_TYPES as readonly string[]).includes(k)),
        { message: "Unknown notification type" }
      ),
  })
  .strict();

/** Merge stored (possibly partial / tampered) prefs over defaults. */
export function resolvePrefs(stored: unknown): NotificationPrefs {
  const out = { ...DEFAULT_PREFS } as NotificationPrefs;
  const events = (stored as { events?: Record<string, unknown> } | null | undefined)?.events;
  if (events && typeof events === "object") {
    for (const t of NOTIFICATION_TYPES) {
      const v = events[t] as Partial<ChannelPref> | undefined;
      if (v && typeof v === "object") {
        out[t] = {
          inApp: typeof v.inApp === "boolean" ? v.inApp : DEFAULT_PREFS[t].inApp,
          email: typeof v.email === "boolean" ? v.email : DEFAULT_PREFS[t].email,
        };
      }
    }
  }
  // Emails for these are sent by existing code; never double up.
  for (const t of EMAIL_SENT_ELSEWHERE) out[t] = { ...out[t], email: false };
  return out;
}

export interface NotificationDTO {
  id: string;
  type: NotificationType;
  severity: NotificationSeverity;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

type Col = Collection<Document>;
let override: Col | null = null;
let indexReady: Promise<void> | null = null;
let emailSenderOverride:
  | ((p: { to: string; subject: string; heading: string; message: string }) => Promise<boolean>)
  | null = null;

export function __setNotificationDepsForTests(deps: {
  col?: Col | null;
  emailSender?: typeof emailSenderOverride;
}) {
  override = deps.col ?? null;
  emailSenderOverride = deps.emailSender ?? null;
  indexReady = null;
}

async function col(): Promise<Col> {
  if (override) return override;
  const { getVaultCollections } = await import("./mongodb");
  return (await getVaultCollections()).vaultNotifications;
}

async function ensureIndexes(c: Col) {
  if (!indexReady) {
    indexReady = (async () => {
      try {
        await c.createIndex(
          { userId: 1, dedupeKey: 1 },
          { name: "vault_notifications_dedupe_unique", unique: true }
        );
        await c.createIndex(
          { userId: 1, hidden: 1, createdAt: -1 },
          { name: "vault_notifications_user_recent" }
        );
        await c.createIndex(
          { expiresAt: 1 },
          { name: "vault_notifications_ttl", expireAfterSeconds: 0 }
        );
      } catch {
        indexReady = null;
      }
    })();
  }
  await indexReady;
}

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/* -------------------------------------------------------------------------- */
/* Sending                                                                    */
/* -------------------------------------------------------------------------- */

export interface NotifyParams {
  userId: string;
  email?: string | null;
  name?: string | null;
  type: NotificationType;
  /** Same key => same notification; repeats are dropped. */
  dedupeKey: string;
  title: string;
  /** Must not contain vault contents. */
  body: string;
  /** Master switch from Settings (emailAlertsEnabled). Default true. */
  emailMasterEnabled?: boolean;
  storedPrefs?: unknown;
  now?: number;
}

export type NotifyResult =
  | { status: "sent"; inApp: boolean; email: "sent" | "failed" | "skipped" }
  | { status: "duplicate" }
  | { status: "disabled" }
  | { status: "error" };

export async function notify(p: NotifyParams): Promise<NotifyResult> {
  try {
    const now = p.now ?? Date.now();
    let stored = p.storedPrefs;
    let masterEmail = p.emailMasterEnabled;
    if (stored === undefined || masterEmail === undefined) {
      const { getVaultCollections } = await import("./mongodb");
      const { vaultPinConfigs } = await getVaultCollections();
      const cfg = await vaultPinConfigs.findOne({ ownerUserId: p.userId });
      stored = stored === undefined ? cfg?.notificationPrefs : stored;
      masterEmail = masterEmail === undefined ? cfg?.emailAlertsEnabled !== false : masterEmail;
    }
    const pref = resolvePrefs(stored)[p.type];
    const wantsEmail =
      pref.email && masterEmail !== false && Boolean(p.email) && (emailSenderOverride ? true : isSseEmailConfigured());
    if (!pref.inApp && !wantsEmail) return { status: "disabled" };

    const c = await col();
    await ensureIndexes(c);
    try {
      await c.insertOne({
        userId: p.userId,
        type: p.type,
        severity: EVENT_META[p.type].severity,
        title: p.title,
        body: p.body,
        dedupeKey: p.dedupeKey,
        hidden: !pref.inApp,
        read: false,
        createdAt: new Date(now),
        expiresAt: new Date(now + RETENTION_MS),
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000 || (err as Error).message === "dup") {
        return { status: "duplicate" };
      }
      throw err;
    }

    let email: "sent" | "failed" | "skipped" = "skipped";
    if (wantsEmail && p.email) {
      email = await sendEmail(p.email, p.name, p.type, p.title, p.body, now);
    }
    return { status: "sent", inApp: pref.inApp, email };
  } catch (err) {
    console.warn("[notify] failed:", err instanceof Error ? err.name : "unknown");
    return { status: "error" };
  }
}

async function sendEmail(
  to: string,
  name: string | null | undefined,
  type: NotificationType,
  title: string,
  body: string,
  now: number
): Promise<"sent" | "failed"> {
  const stamp = new Date(now).toUTCString();
  const message = `Hi ${name || "there"},\n\n${body}\n\nTime: ${stamp}\n\nIf this was you, no action is needed. If not, open SSE Vault, sign out unknown devices and change your Vault PIN. You can choose which alerts you receive in Settings → Notifications.`;
  try {
    if (emailSenderOverride) {
      return (await emailSenderOverride({ to, subject: `SSE Vault: ${title}`, heading: title, message }))
        ? "sent"
        : "failed";
    }
    const r = await sendVaultEmail({
      to,
      subject: `SSE Vault security alert: ${title}`,
      tag: `vault-${type}`,
      template: {
        heading: title,
        message,
        actionLabel: "Review security activity",
        actionUrl: `${getAppBaseUrl()}/vault/devices`,
        accentColor: EVENT_META[type].severity === "critical" ? "#ef4444" : "#f59e0b",
      },
    });
    return r.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

/* -------------------------------------------------------------------------- */
/* Read / mark-read                                                           */
/* -------------------------------------------------------------------------- */

interface NotificationDoc extends Document {
  userId: string;
  type: NotificationType;
  severity: NotificationSeverity;
  title: string;
  body: string;
  read: boolean;
  hidden: boolean;
  createdAt: Date;
}

export async function listNotifications(
  userId: string,
  opts: { limit?: number; unreadOnly?: boolean } = {}
): Promise<{ notifications: NotificationDTO[]; unreadCount: number }> {
  const c = await col();
  await ensureIndexes(c);
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const base = { userId, hidden: false };
  const docs = (await c
    .find(opts.unreadOnly ? { ...base, read: false } : base)
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray()) as unknown as NotificationDoc[];
  const unread = (await c.find({ ...base, read: false }).sort({ createdAt: -1 }).limit(100).toArray()).length;
  return {
    notifications: docs.map((d) => ({
      id: String(d._id),
      type: d.type,
      severity: d.severity,
      title: d.title,
      body: d.body,
      createdAt: new Date(d.createdAt).toISOString(),
      read: Boolean(d.read),
    })),
    unreadCount: unread,
  };
}

/** Ownership is enforced by always filtering on userId. */
export async function markNotificationsRead(
  userId: string,
  ids: string[] | "all"
): Promise<number> {
  const c = await col();
  const { ObjectId } = await import("mongodb");
  const filter: Document =
    ids === "all"
      ? { userId, hidden: false, read: false }
      : {
          userId,
          read: false,
          _id: { $in: ids.filter((i) => ObjectId.isValid(i)).map((i) => new ObjectId(i)) },
        };
  const res = await c.updateMany(filter, { $set: { read: true } });
  return res.modifiedCount ?? 0;
}
