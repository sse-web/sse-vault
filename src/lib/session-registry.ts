/**
 * Server-side session registry.
 *
 * SSE Vault sessions are stateless AES-256-GCM encrypted payloads (the web
 * cookie and the native Bearer token are the same payload). That makes them
 * impossible to revoke on their own, so every session is now ALSO recorded in
 * the `vault_sessions` collection and a payload is only honoured while its
 * registry record is `active`.
 *
 * Migration of sessions issued before this feature existed ("legacy" tokens,
 * no `sid` inside the payload) is lazy and never signs anyone out:
 *   - on first use, a legacy token is adopted into the registry under a
 *     deterministic id (sha256 of the raw token), so it becomes listable and
 *     revocable from then on;
 *   - "revoke other sessions" also records a per-user cutoff so legacy tokens
 *     that have not been seen yet are rejected too.
 * See docs/PHASE1_SECURITY_FOUNDATION.md.
 *
 * Only a SHA-256 hash of the session id is stored. Raw session ids, raw tokens,
 * access/refresh tokens and encryption keys are never written to this
 * collection or to logs.
 */

import crypto from "crypto";
import type { Collection, Document } from "mongodb";
import type { StoredVaultSession } from "./auth";
import {
  describeDevice,
  maskIp,
  sanitizeVersion,
  type DeviceHints,
  type DeviceInfo,
} from "./device-info";
import type { DeviceSessionDTO } from "./device-types";

export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
/** Registry rows are kept this long after the token itself expired (for history). */
const PURGE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ACTIVE = 20;
const SID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

export type SessionRevokeReason =
  | "user"
  | "user_all_others"
  | "logout"
  | "replaced"
  | "limit"
  | "admin";

export interface RequestHints {
  userAgent?: string | null;
  ip?: string | null;
  native?: boolean;
  appVersion?: string | null;
}

export interface ValidatedSession {
  publicId: string;
  legacy: boolean;
}

interface SessionDoc extends Document {
  userId: string;
  publicId: string;
  sidHash: string;
  legacy: boolean;
  status: "active" | "revoked";
  client: DeviceInfo["client"];
  platform: DeviceInfo["platform"];
  deviceType: DeviceInfo["deviceType"];
  deviceName: string;
  browser: string | null;
  appVersion: string | null;
  userAgent: string | null;
  ipHint: string | null;
  createdAt: Date;
  lastActiveAt: Date;
  expiresAt: Date;
  purgeAt: Date;
  revokedAt?: Date | null;
  revokedReason?: SessionRevokeReason | null;
}

type Col = Collection<Document>;

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

function legacyPolicy(): "allow" | "reject" {
  return (process.env.SESSION_LEGACY_TOKENS || "allow").trim().toLowerCase() ===
    "reject"
    ? "reject"
    : "allow";
}

function maxActiveSessions(): number {
  const n = Number.parseInt(process.env.SESSION_MAX_ACTIVE || "", 10);
  return Number.isFinite(n) && n >= 2 && n <= 100 ? n : DEFAULT_MAX_ACTIVE;
}

function storeIpHint(): boolean {
  return (process.env.SESSION_STORE_IP_HINT || "true").trim().toLowerCase() !== "false";
}

/** Same-instance cache of positive validations (0 disables). Default 2s. */
function validationCacheMs(): number {
  const raw = process.env.SESSION_VALIDATION_CACHE_MS;
  if (raw === undefined || raw.trim() === "") return 2000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 && n <= 30_000 ? n : 2000;
}

/* -------------------------------------------------------------------------- */
/* Collections, indexes, test hooks                                           */
/* -------------------------------------------------------------------------- */

let override: { sessions: Col; state: Col } | null = null;
let indexesReady: Promise<void> | null = null;

export function __setSessionCollectionsForTests(
  cols: { sessions: Col; state: Col } | null
): void {
  override = cols;
  indexesReady = null;
  cache.clear();
}

async function cols(): Promise<{ sessions: Col; state: Col }> {
  if (override) return override;
  const { getVaultCollections } = await import("./mongodb");
  const c = await getVaultCollections();
  return { sessions: c.vaultSessions, state: c.vaultSessionState };
}

async function ensureIndexes(sessions: Col): Promise<void> {
  if (!indexesReady) {
    indexesReady = (async () => {
      try {
        await sessions.createIndex(
          { sidHash: 1 },
          { name: "vault_sessions_sid_unique", unique: true }
        );
        await sessions.createIndex(
          { userId: 1, publicId: 1 },
          { name: "vault_sessions_user_public_unique", unique: true }
        );
        await sessions.createIndex(
          { userId: 1, status: 1, lastActiveAt: -1 },
          { name: "vault_sessions_user_status_active" }
        );
        await sessions.createIndex(
          { purgeAt: 1 },
          { name: "vault_sessions_purge_ttl", expireAfterSeconds: 0 }
        );
      } catch (err) {
        // Allow a retry on the next call; never log request data.
        indexesReady = null;
        console.warn(
          "[session-registry] index creation failed:",
          (err as { code?: unknown })?.code ?? "unknown"
        );
      }
    })();
  }
  await indexesReady;
}

/* -------------------------------------------------------------------------- */
/* Hashing / ids                                                              */
/* -------------------------------------------------------------------------- */

export function hashSid(sid: string): string {
  return crypto.createHash("sha256").update(`sid:${sid}`, "utf8").digest("hex");
}

/** Deterministic registry key for a pre-registry token (see module docs). */
export function legacySidHash(rawToken: string): string {
  return crypto
    .createHash("sha256")
    .update(`legacy:${rawToken}`, "utf8")
    .digest("hex");
}

function newSid(): string {
  return crypto.randomBytes(24).toString("base64url");
}
function newPublicId(): string {
  return crypto.randomBytes(12).toString("base64url");
}

export function isValidPublicSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(id);
}

/* -------------------------------------------------------------------------- */
/* Validation cache (positive results only, same instance)                    */
/* -------------------------------------------------------------------------- */

const cache = new Map<
  string,
  { until: number; userId: string; value: ValidatedSession }
>();

function cacheGet(sidHash: string, now: number): ValidatedSession | null {
  const hit = cache.get(sidHash);
  if (!hit) return null;
  if (hit.until <= now) {
    cache.delete(sidHash);
    return null;
  }
  return hit.value;
}

function cachePut(
  sidHash: string,
  userId: string,
  value: ValidatedSession,
  now: number
) {
  const ttl = validationCacheMs();
  if (ttl <= 0) return;
  if (cache.size > 2000) cache.clear();
  cache.set(sidHash, { until: now + ttl, userId, value });
}

function evictUser(userId: string) {
  for (const [k, v] of cache) if (v.userId === userId) cache.delete(k);
}

/* -------------------------------------------------------------------------- */
/* Register                                                                   */
/* -------------------------------------------------------------------------- */

export interface RegisterSessionParams {
  userId: string;
  native: boolean;
  desktop?: boolean;
  hints: RequestHints;
  /** Untrusted device labels supplied by the native app at sign-in. */
  deviceHints?: DeviceHints | null;
  now?: number;
}

export interface RegisteredSession {
  sid: string;
  publicId: string;
  iat: number;
  expiresAt: number;
}

export async function registerSession(
  params: RegisterSessionParams
): Promise<RegisteredSession> {
  const now = params.now ?? Date.now();
  const { sessions } = await cols();
  await ensureIndexes(sessions);

  const sid = newSid();
  const publicId = newPublicId();
  const expiresAt = now + SESSION_MAX_AGE_MS;
  const device = describeDevice({
    userAgent: params.hints.userAgent,
    native: params.native,
    desktop: params.desktop,
    hints: params.deviceHints ?? { appVersion: params.hints.appVersion },
  });

  await sessions.insertOne({
    userId: params.userId,
    publicId,
    sidHash: hashSid(sid),
    legacy: false,
    status: "active",
    ...deviceFields(device),
    ipHint: storeIpHint() ? maskIp(params.hints.ip) : null,
    createdAt: new Date(now),
    lastActiveAt: new Date(now),
    expiresAt: new Date(expiresAt),
    purgeAt: new Date(expiresAt + PURGE_GRACE_MS),
    revokedAt: null,
    revokedReason: null,
  });

  await enforceSessionLimit(sessions, params.userId, publicId, now);
  return { sid, publicId, iat: now, expiresAt };
}

function deviceFields(d: DeviceInfo) {
  return {
    client: d.client,
    platform: d.platform,
    deviceType: d.deviceType,
    deviceName: d.deviceName,
    browser: d.browser,
    appVersion: d.appVersion,
    userAgent: d.userAgent,
  };
}

/** Cap concurrent sessions so repeated sign-ins cannot grow the registry forever. */
async function enforceSessionLimit(
  sessions: Col,
  userId: string,
  keepPublicId: string,
  now: number
) {
  try {
    const limit = maxActiveSessions();
    const active = (await sessions
      .find({ userId, status: "active", expiresAt: { $gt: new Date(now) } })
      .sort({ lastActiveAt: 1 })
      .toArray()) as unknown as SessionDoc[];
    const excess = active.length - limit;
    if (excess <= 0) return;
    const victims = active
      .filter((d) => d.publicId !== keepPublicId)
      .slice(0, excess);
    for (const v of victims) {
      await sessions.updateOne(
        { _id: v._id, status: "active" },
        {
          $set: {
            status: "revoked",
            revokedAt: new Date(now),
            revokedReason: "limit" satisfies SessionRevokeReason,
          },
        }
      );
    }
    if (victims.length) evictUser(userId);
  } catch {
    /* non-fatal */
  }
}

/* -------------------------------------------------------------------------- */
/* Validate                                                                   */
/* -------------------------------------------------------------------------- */

export async function validateSession(params: {
  payload: StoredVaultSession;
  rawToken: string;
  hints?: RequestHints;
  now?: number;
}): Promise<ValidatedSession | null> {
  const now = params.now ?? Date.now();
  const { payload, rawToken } = params;
  const hints = params.hints ?? {};
  const userId = payload.user?.sub;
  if (!userId || typeof payload.expiresAt !== "number" || payload.expiresAt <= now) {
    return null;
  }

  const legacy = !payload.sid;
  if (!legacy && !SID_PATTERN.test(String(payload.sid))) return null;
  if (legacy && legacyPolicy() === "reject") return null;

  const sidHash = legacy ? legacySidHash(rawToken) : hashSid(String(payload.sid));

  const cached = cacheGet(sidHash, now);
  if (cached) return cached;

  const { sessions, state } = await cols();
  await ensureIndexes(sessions);

  const doc = (await sessions.findOne({ sidHash })) as SessionDoc | null;

  if (doc) {
    if (doc.userId !== userId) return null; // defence in depth
    if (doc.status !== "active") return null;
    if (new Date(doc.expiresAt).getTime() <= now) return null;

    const value: ValidatedSession = { publicId: doc.publicId, legacy };
    void touchSession(sessions, doc, hints, now);
    cachePut(sidHash, userId, value, now);
    return value;
  }

  // Not in the registry.
  if (!legacy) return null; // sid-bearing tokens must have been registered

  // Legacy adoption: honour the per-user cutoff written by "revoke others".
  const st = await state.findOne({ _id: userId as unknown as Document["_id"] });
  const cutoff = st?.legacyCutoff ? new Date(st.legacyCutoff as Date).getTime() : 0;
  const derivedIssuedAt = payload.expiresAt - SESSION_MAX_AGE_MS;
  if (derivedIssuedAt <= cutoff) return null;

  const device = describeDevice({
    userAgent: hints.userAgent,
    native: hints.native,
    hints: { appVersion: hints.appVersion },
  });
  await sessions.updateOne(
    { sidHash },
    {
      $setOnInsert: {
        userId,
        publicId: newPublicId(),
        sidHash,
        legacy: true,
        status: "active",
        ...deviceFields(device),
        ipHint: storeIpHint() ? maskIp(hints.ip) : null,
        createdAt: new Date(derivedIssuedAt),
        lastActiveAt: new Date(now),
        expiresAt: new Date(payload.expiresAt),
        purgeAt: new Date(payload.expiresAt + PURGE_GRACE_MS),
        revokedAt: null,
        revokedReason: null,
      },
    },
    { upsert: true }
  );
  // Re-read: another request may have adopted (or a revoke may have landed).
  const adopted = (await sessions.findOne({ sidHash })) as SessionDoc | null;
  if (!adopted || adopted.status !== "active" || adopted.userId !== userId) {
    return null;
  }
  const value: ValidatedSession = { publicId: adopted.publicId, legacy: true };
  cachePut(sidHash, userId, value, now);
  return value;
}

async function touchSession(
  sessions: Col,
  doc: SessionDoc,
  hints: RequestHints,
  now: number
) {
  try {
    const last = new Date(doc.lastActiveAt).getTime();
    const appVersion = sanitizeVersion(hints.appVersion);
    const versionChanged = Boolean(appVersion && appVersion !== doc.appVersion);
    if (now - last < SESSION_TOUCH_INTERVAL_MS && !versionChanged) return;
    const set: Record<string, unknown> = { lastActiveAt: new Date(now) };
    if (versionChanged) set.appVersion = appVersion;
    if (storeIpHint()) {
      const ip = maskIp(hints.ip);
      if (ip) set.ipHint = ip;
    }
    await sessions.updateOne({ _id: doc._id, status: "active" }, { $set: set });
  } catch {
    /* best-effort */
  }
}

/* -------------------------------------------------------------------------- */
/* List / revoke                                                              */
/* -------------------------------------------------------------------------- */

function toDto(doc: SessionDoc, currentPublicId: string | null, now: number): DeviceSessionDTO {
  const revoked = doc.status === "revoked";
  const expired = !revoked && new Date(doc.expiresAt).getTime() <= now;
  return {
    id: doc.publicId,
    current: doc.publicId === currentPublicId,
    status: revoked ? "revoked" : expired ? "expired" : "active",
    client: doc.client,
    platform: doc.platform,
    deviceType: doc.deviceType,
    deviceName: doc.deviceName,
    browser: doc.browser ?? null,
    appVersion: doc.appVersion ?? null,
    ipHint: doc.ipHint ?? null,
    createdAt: new Date(doc.createdAt).toISOString(),
    createdApproximate: Boolean(doc.legacy),
    lastActiveAt: new Date(doc.lastActiveAt).toISOString(),
    expiresAt: new Date(doc.expiresAt).toISOString(),
    revokedAt: doc.revokedAt ? new Date(doc.revokedAt).toISOString() : null,
    revokedReason: (doc.revokedReason as SessionRevokeReason | null) ?? null,
  };
}

export async function listSessions(
  userId: string,
  currentPublicId: string | null,
  now = Date.now()
): Promise<DeviceSessionDTO[]> {
  const { sessions } = await cols();
  await ensureIndexes(sessions);
  const docs = (await sessions
    .find({ userId })
    .sort({ lastActiveAt: -1 })
    .limit(100)
    .toArray()) as unknown as SessionDoc[];
  return docs.map((d) => toDto(d, currentPublicId, now));
}

export type RevokeResult = "revoked" | "already_revoked" | "not_found";

/** Ownership is enforced by filtering on BOTH userId and publicId. */
export async function revokeSession(
  userId: string,
  publicId: string,
  reason: SessionRevokeReason,
  now = Date.now()
): Promise<RevokeResult> {
  if (!isValidPublicSessionId(publicId)) return "not_found";
  const { sessions } = await cols();
  const doc = (await sessions.findOne({ userId, publicId })) as SessionDoc | null;
  if (!doc) return "not_found";
  if (doc.status === "revoked") return "already_revoked";
  await sessions.updateOne(
    { _id: doc._id, userId, status: "active" },
    {
      $set: {
        status: "revoked",
        revokedAt: new Date(now),
        revokedReason: reason,
      },
    }
  );
  evictUser(userId);
  return "revoked";
}

/**
 * Revoke every active session of the user except `currentPublicId`.
 * Also writes the legacy cutoff so pre-registry tokens that were never seen
 * (and therefore have no registry row yet) are rejected as well.
 */
export async function revokeOtherSessions(
  userId: string,
  currentPublicId: string,
  now = Date.now()
): Promise<{ revokedCount: number }> {
  if (!isValidPublicSessionId(currentPublicId)) return { revokedCount: 0 };
  const { sessions, state } = await cols();
  await ensureIndexes(sessions);

  await state.updateOne(
    { _id: userId as unknown as Document["_id"] },
    { $set: { legacyCutoff: new Date(now), updatedAt: new Date(now) } },
    { upsert: true }
  );

  const res = await sessions.updateMany(
    {
      userId,
      status: "active",
      publicId: { $ne: currentPublicId },
      expiresAt: { $gt: new Date(now) },
    },
    {
      $set: {
        status: "revoked",
        revokedAt: new Date(now),
        revokedReason: "user_all_others" satisfies SessionRevokeReason,
      },
    }
  );
  evictUser(userId);
  return { revokedCount: res.modifiedCount ?? 0 };
}

export interface SessionSummary {
  activeCount: number;
  otherActiveCount: number;
  staleOtherCount: number;
  lastSignInAt: string | null;
}

export function summarizeSessions(
  sessions: DeviceSessionDTO[],
  staleAfterDays = 14,
  now = Date.now()
): SessionSummary {
  const active = sessions.filter((s) => s.status === "active");
  const others = active.filter((s) => !s.current);
  const staleMs = staleAfterDays * 24 * 60 * 60 * 1000;
  return {
    activeCount: active.length,
    otherActiveCount: others.length,
    staleOtherCount: others.filter(
      (s) => now - new Date(s.lastActiveAt).getTime() > staleMs
    ).length,
    lastSignInAt: sessions.length
      ? sessions.reduce((a, b) => (a.createdAt > b.createdAt ? a : b)).createdAt
      : null,
  };
}

/**
 * True when this user already had other sessions, but none from the same kind
 * of device (client + platform + device label). The very first sign-in of an
 * account is not "new device" (there is nothing to compare against).
 */
export async function isNewDeviceForUser(userId: string, publicId: string): Promise<boolean> {
  const { sessions } = await cols();
  const docs = (await sessions.find({ userId }).limit(100).toArray()) as unknown as SessionDoc[];
  const mine = docs.find((d) => d.publicId === publicId);
  const others = docs.filter((d) => d.publicId !== publicId);
  if (!mine || others.length === 0) return false;
  return !others.some(
    (o) => o.client === mine.client && o.platform === mine.platform && o.deviceName === mine.deviceName
  );
}
