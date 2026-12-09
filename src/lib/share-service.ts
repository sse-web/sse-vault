/**
 * Secure, revocable, time-limited sharing of vault entries.
 *
 * Security model
 *  - The server picks the fields from the owner's own entry (ownership is
 *    checked by the route), builds a JSON payload and encrypts it with a fresh
 *    random AES-256-GCM key. The key is returned ONCE to the owner and goes
 *    only into the URL FRAGMENT (`/s/<id>#<key>`). Browsers never send the
 *    fragment to servers, proxies, logs or analytics, and it is not stored in
 *    the database, so a database leak or a log review cannot decrypt a share.
 *  - The recipient's browser decrypts locally with WebCrypto.
 *  - GCM additional data binds the ciphertext to its share id.
 *  - Access limits (expiry, max views, optional passcode, revocation) are
 *    enforced server-side before any ciphertext is released. Views are consumed
 *    with a single atomic conditional update, so concurrent requests cannot
 *    exceed the limit.
 *  - Once the last view is consumed, or the share is revoked, the ciphertext is
 *    erased immediately; expired metadata is purged by a TTL index.
 *  - The share payload is a SNAPSHOT: editing the entry later does not change
 *    it, and wallet records (cards, bank, identity) can never be shared.
 *
 * Passcodes, keys, ciphertext and payloads are never logged.
 */

import crypto from "crypto";
import { promisify } from "util";
import { z } from "zod";
import type { Collection, Document } from "mongodb";
import { maskIp, describeDevice } from "./device-info";

const scrypt = promisify(crypto.scrypt) as (
  pw: string,
  salt: Buffer,
  keylen: number
) => Promise<Buffer>;

export const SHARE_EXPIRY_MINUTES = [10, 60, 1440, 10080, 43200] as const;
export const SHARE_MAX_VIEWS_CAP = 100;
export const SHARE_MAX_ACTIVE_PER_USER = 50;
export const PASSCODE_MAX_FAILURES = 5;
export const PASSCODE_LOCK_MS = 15 * 60 * 1000;
const PURGE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const SHARE_AAD_PREFIX = "sse-share|v1|";

export const SHAREABLE_LOGIN_FIELDS = ["url", "username", "email", "password", "notes", "customFields"] as const;
export type ShareField = (typeof SHAREABLE_LOGIN_FIELDS)[number];

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

export const createShareSchema = z
  .object({
    itemId: z.string().min(1).max(64),
    // The legacy client sends "10" | "60" | "1440" as strings.
    expiresMinutes: z
      .union([z.string(), z.number()])
      .transform((v) => Number(v))
      .refine((n) => (SHARE_EXPIRY_MINUTES as readonly number[]).includes(n), "Choose a valid expiry.")
      .optional()
      .default(60),
    maxViews: z.number().int().min(1).max(SHARE_MAX_VIEWS_CAP).optional().default(1),
    fields: z.array(z.enum(SHAREABLE_LOGIN_FIELDS)).min(1).max(SHAREABLE_LOGIN_FIELDS.length).optional(),
    passcode: z.string().min(6, "Passcode must be at least 6 characters.").max(64).optional(),
  })
  .strict();
export type CreateShareInput = z.infer<typeof createShareSchema>;

export function isValidShareId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{22}$/.test(id);
}

/* -------------------------------------------------------------------------- */
/* Payload                                                                    */
/* -------------------------------------------------------------------------- */

export interface SharedField {
  key: string;
  label: string;
  value: string;
  secret: boolean;
}
export interface SharePayload {
  v: 1;
  title: string;
  entryType: "login" | "note";
  fields: SharedField[];
}

export interface ShareableItem {
  entryType: string;
  label: string;
  appName: string;
  url: string;
  authType: string;
  username: string | null;
  email: string | null;
  password: string | null;
  notes: string | null;
  customFields: Array<{ label: string; value: string; hidden: boolean }>;
  decryptionStatus: string;
}

export type BuildResult = { ok: true; payload: SharePayload } | { ok: false; error: string; code: string };

export function buildSharePayload(item: ShareableItem, fields?: ShareField[]): BuildResult {
  if (item.entryType === "card") {
    return { ok: false, code: "NOT_SHAREABLE", error: "Wallet records (cards, bank accounts, identity documents) cannot be shared." };
  }
  if (item.decryptionStatus === "locked") {
    return { ok: false, code: "LOCKED_ITEM", error: "This entry cannot be decrypted right now, so it cannot be shared." };
  }
  const isNote = item.entryType === "note";
  const wanted = new Set<ShareField>(
    fields && fields.length ? fields : isNote ? ["notes"] : ["username", "email", "password"]
  );
  const out: SharedField[] = [];
  const add = (key: string, label: string, value: string | null | undefined, secret: boolean) => {
    if (value && value.trim()) out.push({ key, label, value, secret });
  };
  if (!isNote && wanted.has("url") && item.url && !/\.local\/?$/.test(item.url)) add("url", "Website", item.url, false);
  if (!isNote && wanted.has("username")) add("username", "Username", item.username, false);
  if (!isNote && wanted.has("email")) add("email", "Email", item.email, false);
  if (!isNote && wanted.has("password") && item.authType === "password") add("password", "Password", item.password, true);
  if (wanted.has("notes")) add("notes", isNote ? "Note" : "Notes", item.notes, isNote);
  if (wanted.has("customFields")) {
    item.customFields.forEach((f, i) => add(`custom_${i}`, f.label || "Field", f.value, f.hidden));
  }
  if (out.length === 0) {
    return { ok: false, code: "NOTHING_TO_SHARE", error: "The selected fields are empty for this entry." };
  }
  return {
    ok: true,
    payload: { v: 1, title: item.label || item.appName || "Shared entry", entryType: isNote ? "note" : "login", fields: out },
  };
}

/* -------------------------------------------------------------------------- */
/* Crypto                                                                     */
/* -------------------------------------------------------------------------- */

export function newShareId(): string {
  return crypto.randomBytes(16).toString("base64url"); // 22 chars
}

export interface EncryptedShare {
  /** base64url key: goes ONLY into the URL fragment. */
  key: string;
  iv: string;
  /** base64(ciphertext || 16-byte GCM tag), the layout WebCrypto expects. */
  ciphertext: string;
}

export function encryptSharePayload(shareId: string, payload: SharePayload): EncryptedShare {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(SHARE_AAD_PREFIX + shareId, "utf8"));
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return {
    key: key.toString("base64url"),
    iv: iv.toString("base64"),
    ciphertext: Buffer.concat([enc, cipher.getAuthTag()]).toString("base64"),
  };
}

/** Reference decryptor (the browser page does the same with WebCrypto). Used by tests. */
export function decryptSharePayload(shareId: string, key: string, iv: string, ciphertext: string): SharePayload {
  const buf = Buffer.from(ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(SHARE_AAD_PREFIX + shareId, "utf8"));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  const dec = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]);
  return JSON.parse(dec.toString("utf8")) as SharePayload;
}

export async function hashPasscode(passcode: string, saltHex?: string) {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : crypto.randomBytes(16);
  const hash = await scrypt(passcode.normalize("NFKC"), salt, 32);
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}

export async function verifyPasscode(passcode: string, saltHex: string, hashHex: string): Promise<boolean> {
  const { hash } = await hashPasscode(passcode, saltHex);
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(hashHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

type Col = Collection<Document>;
let override: { shares: Col; events: Col } | null = null;
let indexReady: Promise<void> | null = null;

export function __setShareCollectionsForTests(c: { shares: Col; events: Col } | null) {
  override = c;
  indexReady = null;
}

async function cols(): Promise<{ shares: Col; events: Col }> {
  if (override) return override;
  const { getVaultCollections } = await import("./mongodb");
  const c = await getVaultCollections();
  return { shares: c.vaultSecureShares, events: c.vaultShareEvents };
}

async function ensureIndexes(c: { shares: Col; events: Col }) {
  if (!indexReady) {
    indexReady = (async () => {
      try {
        await c.shares.createIndex({ ownerUserId: 1, createdAt: -1 }, { name: "vault_secure_shares_owner" });
        await c.shares.createIndex({ purgeAt: 1 }, { name: "vault_secure_shares_ttl", expireAfterSeconds: 0 });
        await c.events.createIndex({ shareId: 1, at: -1 }, { name: "vault_share_events_share" });
        await c.events.createIndex({ ownerUserId: 1, at: -1 }, { name: "vault_share_events_owner" });
        await c.events.createIndex({ expiresAt: 1 }, { name: "vault_share_events_ttl", expireAfterSeconds: 0 });
      } catch {
        indexReady = null;
      }
    })();
  }
  await indexReady;
}

export type ShareEventType =
  | "created"
  | "viewed"
  | "denied_passcode"
  | "denied_locked"
  | "denied_unavailable"
  | "revoked";

export interface RequestInfo {
  ip?: string | null;
  userAgent?: string | null;
}

async function logEvent(
  c: { events: Col },
  shareId: string,
  ownerUserId: string,
  type: ShareEventType,
  info: RequestInfo | undefined,
  now: number
) {
  try {
    await c.events.insertOne({
      shareId,
      ownerUserId,
      type,
      at: new Date(now),
      // Coarse hint + device label only; never full IP, never secrets.
      ipHint: maskIp(info?.ip ?? null),
      device: info?.userAgent ? describeDevice({ userAgent: info.userAgent }).deviceName : null,
      expiresAt: new Date(now + EVENT_RETENTION_MS),
    });
  } catch {
    /* auditing must not break the request */
  }
}

/* ------------------------------- owner side ------------------------------- */

export interface OwnerShareDTO {
  id: string;
  itemId: string;
  status: "active" | "expired" | "revoked" | "exhausted";
  fields: string[];
  createdAt: string;
  expiresAt: string;
  maxViews: number;
  viewCount: number;
  viewsLeft: number;
  hasPasscode: boolean;
  lastAccessedAt: string | null;
  revokedAt: string | null;
}

function statusOf(d: Document, now: number): OwnerShareDTO["status"] {
  if (d.revokedAt) return "revoked";
  if (new Date(d.expiresAt).getTime() <= now) return "expired";
  if (Number(d.viewsLeft) <= 0) return "exhausted";
  return "active";
}

function toOwnerDto(d: Document, now: number): OwnerShareDTO {
  return {
    id: String(d._id),
    itemId: String(d.itemId),
    status: statusOf(d, now),
    fields: Array.isArray(d.fieldKeys) ? (d.fieldKeys as string[]) : [],
    createdAt: new Date(d.createdAt).toISOString(),
    expiresAt: new Date(d.expiresAt).toISOString(),
    maxViews: Number(d.maxViews) || 1,
    viewCount: Number(d.viewCount) || 0,
    viewsLeft: Math.max(0, Number(d.viewsLeft) || 0),
    hasPasscode: Boolean(d.passcodeHash),
    lastAccessedAt: d.lastAccessedAt ? new Date(d.lastAccessedAt).toISOString() : null,
    revokedAt: d.revokedAt ? new Date(d.revokedAt).toISOString() : null,
  };
}

export type CreateResult =
  | { ok: true; id: string; key: string; expiresAt: Date }
  | { ok: false; code: "SHARE_LIMIT"; error: string };

export async function createShare(p: {
  ownerUserId: string;
  itemId: string;
  payload: SharePayload;
  expiresMinutes: number;
  maxViews: number;
  passcode?: string;
  info?: RequestInfo;
  now?: number;
}): Promise<CreateResult> {
  const now = p.now ?? Date.now();
  const c = await cols();
  await ensureIndexes(c);

  const existing = (await c.shares
    .find({ ownerUserId: p.ownerUserId, revokedAt: null, expiresAt: { $gt: new Date(now) } })
    .limit(SHARE_MAX_ACTIVE_PER_USER + 1)
    .toArray()) as Document[];
  if (existing.filter((d) => Number(d.viewsLeft) > 0).length >= SHARE_MAX_ACTIVE_PER_USER) {
    return { ok: false, code: "SHARE_LIMIT", error: `You can have at most ${SHARE_MAX_ACTIVE_PER_USER} active share links. Revoke some first.` };
  }

  const id = newShareId();
  const enc = encryptSharePayload(id, p.payload);
  const pass = p.passcode ? await hashPasscode(p.passcode) : null;
  const expiresAt = new Date(now + p.expiresMinutes * 60_000);

  await c.shares.insertOne({
    _id: id as unknown as Document["_id"],
    ownerUserId: p.ownerUserId,
    itemId: p.itemId,
    fieldKeys: p.payload.fields.map((f) => f.key.replace(/^custom_\d+$/, "customFields")).filter((v, i, a) => a.indexOf(v) === i),
    iv: enc.iv,
    ciphertext: enc.ciphertext,
    passcodeHash: pass?.hash ?? null,
    passcodeSalt: pass?.salt ?? null,
    passcodeFailures: 0,
    lockedUntil: null,
    maxViews: p.maxViews,
    viewsLeft: p.maxViews,
    viewCount: 0,
    lastAccessedAt: null,
    revokedAt: null,
    createdAt: new Date(now),
    expiresAt,
    purgeAt: new Date(expiresAt.getTime() + PURGE_GRACE_MS),
  });
  await logEvent(c, id, p.ownerUserId, "created", p.info, now);
  return { ok: true, id, key: enc.key, expiresAt };
}

export async function listShares(ownerUserId: string, now = Date.now()): Promise<OwnerShareDTO[]> {
  const c = await cols();
  await ensureIndexes(c);
  const docs = (await c.shares.find({ ownerUserId }).sort({ createdAt: -1 }).limit(100).toArray()) as Document[];
  return docs.map((d) => toOwnerDto(d, now));
}

export async function revokeShare(ownerUserId: string, id: string, info?: RequestInfo, now = Date.now()): Promise<"revoked" | "already" | "not_found"> {
  if (!isValidShareId(id)) return "not_found";
  const c = await cols();
  const doc = await c.shares.findOne({ _id: id as unknown as Document["_id"], ownerUserId });
  if (!doc) return "not_found";
  if (doc.revokedAt) return "already";
  await c.shares.updateOne(
    { _id: id as unknown as Document["_id"], ownerUserId, revokedAt: null },
    { $set: { revokedAt: new Date(now), ciphertext: null, iv: null, viewsLeft: 0 } }
  );
  await logEvent(c, id, ownerUserId, "revoked", info, now);
  return "revoked";
}

export interface ShareEventDTO {
  type: ShareEventType;
  at: string;
  ipHint: string | null;
  device: string | null;
}

export async function listShareEvents(ownerUserId: string, id: string): Promise<ShareEventDTO[] | null> {
  if (!isValidShareId(id)) return null;
  const c = await cols();
  const doc = await c.shares.findOne({ _id: id as unknown as Document["_id"], ownerUserId });
  if (!doc) return null;
  const rows = (await c.events.find({ shareId: id, ownerUserId }).sort({ at: -1 }).limit(100).toArray()) as Document[];
  return rows.map((r) => ({
    type: r.type as ShareEventType,
    at: new Date(r.at).toISOString(),
    ipHint: (r.ipHint as string | null) ?? null,
    device: (r.device as string | null) ?? null,
  }));
}

/* ------------------------------ recipient side ----------------------------- */

export interface PublicShareMeta {
  available: boolean;
  requiresPasscode: boolean;
  expiresAt: string | null;
  viewsLeft: number | null;
}

/** Read-only status check. Does NOT consume a view and never returns ciphertext. */
export async function getPublicMeta(id: string, now = Date.now()): Promise<PublicShareMeta> {
  const none: PublicShareMeta = { available: false, requiresPasscode: false, expiresAt: null, viewsLeft: null };
  if (!isValidShareId(id)) return none;
  const c = await cols();
  const d = await c.shares.findOne({ _id: id as unknown as Document["_id"] });
  if (!d || statusOf(d, now) !== "active" || !d.ciphertext) return none;
  return {
    available: true,
    requiresPasscode: Boolean(d.passcodeHash),
    expiresAt: new Date(d.expiresAt).toISOString(),
    viewsLeft: Number(d.viewsLeft),
  };
}

export type AccessResult =
  | { ok: true; iv: string; ciphertext: string; viewsLeft: number; expiresAt: string }
  | { ok: false; reason: "unavailable" | "passcode_required" | "passcode_wrong" | "locked"; retryAfterSec?: number; attemptsLeft?: number };

export async function accessShare(
  id: string,
  passcode: string | undefined,
  info?: RequestInfo,
  now = Date.now()
): Promise<AccessResult> {
  if (!isValidShareId(id)) return { ok: false, reason: "unavailable" };
  const c = await cols();
  const oid = id as unknown as Document["_id"];
  const doc = await c.shares.findOne({ _id: oid });
  const owner = doc ? String(doc.ownerUserId) : "";

  if (!doc || statusOf(doc, now) !== "active" || !doc.ciphertext) {
    if (doc) await logEvent(c, id, owner, "denied_unavailable", info, now);
    return { ok: false, reason: "unavailable" };
  }

  if (doc.passcodeHash) {
    const lockedUntil = doc.lockedUntil ? new Date(doc.lockedUntil).getTime() : 0;
    if (lockedUntil > now) {
      await logEvent(c, id, owner, "denied_locked", info, now);
      return { ok: false, reason: "locked", retryAfterSec: Math.ceil((lockedUntil - now) / 1000) };
    }
    if (!passcode) return { ok: false, reason: "passcode_required" };
    const ok = await verifyPasscode(passcode, String(doc.passcodeSalt), String(doc.passcodeHash));
    if (!ok) {
      const failures = Number(doc.passcodeFailures || 0) + 1;
      const lock = failures >= PASSCODE_MAX_FAILURES;
      await c.shares.updateOne(
        { _id: oid },
        { $set: { passcodeFailures: lock ? 0 : failures, lockedUntil: lock ? new Date(now + PASSCODE_LOCK_MS) : null } }
      );
      await logEvent(c, id, owner, "denied_passcode", info, now);
      return lock
        ? { ok: false, reason: "locked", retryAfterSec: PASSCODE_LOCK_MS / 1000 }
        : { ok: false, reason: "passcode_wrong", attemptsLeft: PASSCODE_MAX_FAILURES - failures };
    }
  }

  // Atomic consume: only succeeds while the share is still active and has views left.
  const res = await c.shares.updateOne(
    { _id: oid, revokedAt: null, expiresAt: { $gt: new Date(now) }, viewsLeft: { $gt: 0 } },
    { $inc: { viewsLeft: -1, viewCount: 1 }, $set: { lastAccessedAt: new Date(now), passcodeFailures: 0 } }
  );
  if (res.modifiedCount !== 1) {
    await logEvent(c, id, owner, "denied_unavailable", info, now);
    return { ok: false, reason: "unavailable" };
  }

  const fresh = await c.shares.findOne({ _id: oid });
  if (!fresh || !fresh.ciphertext) return { ok: false, reason: "unavailable" };
  const out: AccessResult = {
    ok: true,
    iv: String(fresh.iv),
    ciphertext: String(fresh.ciphertext),
    viewsLeft: Math.max(0, Number(fresh.viewsLeft)),
    expiresAt: new Date(fresh.expiresAt).toISOString(),
  };
  await logEvent(c, id, owner, "viewed", info, now);

  // Last view consumed: erase the ciphertext right away.
  if (Number(fresh.viewsLeft) <= 0) {
    await c.shares
      .updateOne({ _id: oid, viewsLeft: 0 }, { $set: { ciphertext: null, iv: null } })
      .catch(() => {});
  }
  return out;
}
