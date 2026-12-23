/**
 * Small MongoDB-backed fixed-window rate limiter for sensitive endpoints.
 *
 * Works across serverless instances (state lives in `vault_rate_limits`, one
 * document per subject+window, removed by a TTL index). Subjects are the
 * authenticated user id (never raw IPs), so limits are per account.
 *
 * Availability policy: if MongoDB errors, the limiter FAILS OPEN (the request
 * is allowed and an error name is logged). Brute-force protection for PINs
 * does not rely on this limiter; it uses the existing persistent lockout.
 */

import type { Collection, Document } from "mongodb";
import { NextResponse } from "next/server";

export interface RateLimitRule {
  /** Stable name of the limited action, e.g. "backup-verify". */
  scope: string;
  limit: number;
  windowMs: number;
}

export const RATE_RULES = {
  breachCheck: { scope: "breach-check", limit: 6, windowMs: 60 * 60 * 1000 },
  breachMonitorConfig: { scope: "breach-monitor-config", limit: 20, windowMs: 10 * 60 * 1000 },
  backupVerify: { scope: "backup-verify", limit: 8, windowMs: 10 * 60 * 1000 },
  backupImport: { scope: "backup-import", limit: 12, windowMs: 10 * 60 * 1000 },
  backupExport: { scope: "backup-export", limit: 8, windowMs: 10 * 60 * 1000 },
  deviceRevoke: { scope: "device-revoke", limit: 20, windowMs: 10 * 60 * 1000 },
  passkeyManage: { scope: "passkey-manage", limit: 15, windowMs: 10 * 60 * 1000 },
  reauth: { scope: "reauth", limit: 10, windowMs: 10 * 60 * 1000 },
  notificationPrefs: { scope: "notification-prefs", limit: 30, windowMs: 10 * 60 * 1000 },
  walletReveal: { scope: "wallet-reveal", limit: 30, windowMs: 10 * 60 * 1000 },
  shareCreate: { scope: "share-create", limit: 20, windowMs: 10 * 60 * 1000 },
  shareManage: { scope: "share-manage", limit: 60, windowMs: 10 * 60 * 1000 },
  /** Public recipients: subject is an HMAC of the client IP + share id, never the raw IP. */
  shareAccess: { scope: "share-access", limit: 20, windowMs: 10 * 60 * 1000 },
  folderManage: { scope: "folder-manage", limit: 60, windowMs: 10 * 60 * 1000 },
  notificationRead: { scope: "notification-read", limit: 120, windowMs: 10 * 60 * 1000 },
} satisfies Record<string, RateLimitRule>;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

type Col = Collection<Document>;
let override: Col | null = null;
let indexReady: Promise<void> | null = null;

export function __setRateLimitCollectionForTests(c: Col | null) {
  override = c;
  indexReady = null;
}

async function col(): Promise<Col> {
  if (override) return override;
  const { getVaultCollections } = await import("./mongodb");
  return (await getVaultCollections()).vaultRateLimits;
}

async function ensureIndex(c: Col) {
  if (!indexReady) {
    indexReady = c
      .createIndex({ expiresAt: 1 }, { name: "vault_rate_limits_ttl", expireAfterSeconds: 0 })
      .then(() => undefined)
      .catch(() => {
        indexReady = null;
      });
  }
  await indexReady;
}

export async function checkRateLimit(
  rule: RateLimitRule,
  subject: string,
  now = Date.now()
): Promise<RateLimitResult> {
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const windowEnd = windowStart + rule.windowMs;
  const id = `${rule.scope}:${subject}:${windowStart}`;
  const c = await col();
  await ensureIndex(c);
  await c.updateOne(
    { _id: id as unknown as Document["_id"] },
    {
      $inc: { count: 1 },
      $setOnInsert: { scope: rule.scope, expiresAt: new Date(windowEnd + 60_000) },
    },
    { upsert: true }
  );
  const doc = await c.findOne({ _id: id as unknown as Document["_id"] });
  const count = Number(doc?.count ?? 1);
  return {
    allowed: count <= rule.limit,
    limit: rule.limit,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSec: Math.max(1, Math.ceil((windowEnd - now) / 1000)),
  };
}

/**
 * Returns a 429 response when the caller is over the limit, otherwise null.
 * Fails open on storage errors.
 */
export async function rateLimitResponse(
  rule: RateLimitRule,
  subject: string
): Promise<NextResponse | null> {
  try {
    const r = await checkRateLimit(rule, subject);
    if (r.allowed) return null;
    return NextResponse.json(
      {
        error: `Too many requests. Please wait ${r.retryAfterSec} seconds and try again.`,
        code: "RATE_LIMITED",
        retryAfterSec: r.retryAfterSec,
      },
      {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(r.retryAfterSec) },
      }
    );
  } catch (err) {
    console.warn("[rate-limit] storage error, failing open:", err instanceof Error ? err.name : "unknown");
    return null;
  }
}
