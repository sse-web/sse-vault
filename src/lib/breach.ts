/**
 * Breach monitoring (Have I Been Pwned "Pwned Passwords", k-anonymity).
 *
 * Privacy
 *  - Plaintext passwords and full hashes are never sent anywhere. For each
 *    password we compute SHA-1 locally on the server and send ONLY the first 5
 *    hex characters to api.pwnedpasswords.com (with Add-Padding), then compare
 *    the returned suffixes locally.
 *  - The result cache stores an HMAC of the hash (keyed with a server secret),
 *    never the SHA-1 itself, so a database leak cannot be used to crack weak
 *    passwords offline. It also stores only entry ids, counts and timestamps.
 *
 * Caching
 *  - A result is reused for BREACH_CACHE_HOURS (default 168 = 7 days) as long as
 *    the entry's password has not changed (the HMAC differs when it does).
 *    Only successful lookups are cached; failures are never cached and are
 *    reported as "unchecked", never as safe.
 */

import crypto from "crypto";
import type { StoredBreachSummaryDTO } from "./device-types";

export interface BreachEntryInput {
  id: string;
  password: string;
}

export interface CachedResult {
  entryId: string;
  fp: string;
  count: number;
  checkedAt: Date;
}

export interface BreachDeps {
  /** Returns the HIBP range response text, or null when the lookup failed. */
  fetchRange: (prefix: string) => Promise<string | null>;
  getCached: (entryIds: string[]) => Promise<CachedResult[]>;
  putCached: (rows: CachedResult[]) => Promise<void>;
  now?: number;
  ttlMs?: number;
  /** Ignore cached results (manual "re-check now"). */
  force?: boolean;
  secret?: string;
}

export interface BreachRunResult {
  checkedCount: number;
  compromised: Array<{ id: string; count: number }>;
  uncheckedIds: string[];
  cacheHits: number;
  requests: number;
}

export function cacheTtlMs(): number {
  const h = Number.parseInt(process.env.BREACH_CACHE_HOURS || "", 10);
  const hours = Number.isFinite(h) && h >= 1 && h <= 24 * 30 ? h : 168;
  return hours * 60 * 60 * 1000;
}

function hmacSecret(): string {
  return (
    process.env.VAULT_ENCRYPTION_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    "dev-breach-cache-fallback"
  ).trim();
}

export function sha1Upper(password: string): string {
  return crypto.createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
}

export function fingerprintOf(sha1: string, secret = hmacSecret()): string {
  return crypto.createHmac("sha256", `breach-cache:${secret}`).update(sha1).digest("hex").slice(0, 32);
}

/** Parses a HIBP range body into suffix -> count (padding rows with 0 are dropped). */
export function parseRange(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const [suf, cnt] = line.split(":");
    if (suf && cnt) {
      const n = Number.parseInt(cnt.trim(), 10);
      if (n > 0) counts.set(suf.trim().toUpperCase(), n);
    }
  }
  return counts;
}

export async function checkPasswords(
  entries: BreachEntryInput[],
  deps: BreachDeps
): Promise<BreachRunResult> {
  const now = deps.now ?? Date.now();
  const ttl = deps.ttlMs ?? cacheTtlMs();
  const secret = deps.secret ?? hmacSecret();

  const hashed = entries.map((e) => {
    const sha1 = sha1Upper(e.password);
    return { id: e.id, prefix: sha1.slice(0, 5), suffix: sha1.slice(5), fp: fingerprintOf(sha1, secret) };
  });

  const cachedById = new Map<string, CachedResult>();
  if (!deps.force && hashed.length > 0) {
    for (const row of await deps.getCached(hashed.map((h) => h.id))) cachedById.set(row.entryId, row);
  }

  const compromised: Array<{ id: string; count: number }> = [];
  const uncheckedIds = new Set<string>();
  let cacheHits = 0;
  let checked = 0;
  const pending: typeof hashed = [];

  for (const h of hashed) {
    const c = cachedById.get(h.id);
    if (c && c.fp === h.fp && now - new Date(c.checkedAt).getTime() < ttl) {
      cacheHits += 1;
      checked += 1;
      if (c.count > 0) compromised.push({ id: h.id, count: c.count });
    } else {
      pending.push(h);
    }
  }

  const byPrefix = new Map<string, typeof hashed>();
  for (const h of pending) {
    const list = byPrefix.get(h.prefix) || [];
    list.push(h);
    byPrefix.set(h.prefix, list);
  }

  const toCache: CachedResult[] = [];
  const prefixes = Array.from(byPrefix.entries());
  let requests = 0;
  for (let i = 0; i < prefixes.length; i += 8) {
    await Promise.all(
      prefixes.slice(i, i + 8).map(async ([prefix, group]) => {
        requests += 1;
        let text: string | null = null;
        try {
          text = await deps.fetchRange(prefix);
        } catch {
          text = null;
        }
        if (text === null) {
          group.forEach((g) => uncheckedIds.add(g.id));
          return;
        }
        const counts = parseRange(text);
        for (const g of group) {
          const hits = counts.get(g.suffix) ?? 0;
          checked += 1;
          if (hits > 0) compromised.push({ id: g.id, count: hits });
          toCache.push({ entryId: g.id, fp: g.fp, count: hits, checkedAt: new Date(now) });
        }
      })
    );
  }

  if (toCache.length > 0) {
    try {
      await deps.putCached(toCache);
    } catch {
      /* cache is an optimisation only */
    }
  }

  return { checkedCount: checked, compromised, uncheckedIds: Array.from(uncheckedIds), cacheHits, requests };
}

export function toSummary(r: BreachRunResult, now = Date.now()): StoredBreachSummaryDTO {
  return {
    checkedAt: new Date(now).toISOString(),
    checkedCount: r.checkedCount,
    compromised: r.compromised,
    uncheckedCount: r.uncheckedIds.length,
    status: r.uncheckedIds.length > 0 ? "partial" : "complete",
  };
}

/** Stable key for "this exact set of breached entries", for notification de-duplication. */
export function breachSetKey(compromised: Array<{ id: string }>): string {
  const ids = compromised.map((c) => c.id).sort();
  return crypto.createHash("sha256").update(ids.join(",")).digest("hex").slice(0, 16);
}

/* ------------------------------ HIBP + Mongo ------------------------------ */

export async function hibpFetchRange(prefix: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true", "User-Agent": "SSE-Vault-BreachCheck" },
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/** Mongo-backed cache store for a single user. */
export async function mongoCacheDeps(userId: string): Promise<Pick<BreachDeps, "getCached" | "putCached">> {
  const { getVaultCollections } = await import("./mongodb");
  const { vaultBreachCache } = await getVaultCollections();
  try {
    await vaultBreachCache.createIndex({ userId: 1, entryId: 1 }, { name: "vault_breach_cache_user_entry", unique: true });
    await vaultBreachCache.createIndex({ expiresAt: 1 }, { name: "vault_breach_cache_ttl", expireAfterSeconds: 0 });
  } catch {
    /* indexes are an optimisation; ignore races */
  }
  const keep = cacheTtlMs();
  return {
    getCached: async (ids) => {
      const rows = await vaultBreachCache.find({ userId, entryId: { $in: ids } }).toArray();
      return rows.map((r) => ({
        entryId: String(r.entryId),
        fp: String(r.fp),
        count: Number(r.count) || 0,
        checkedAt: new Date(r.checkedAt as Date),
      }));
    },
    putCached: async (rows) => {
      await vaultBreachCache.bulkWrite(
        rows.map((r) => ({
          updateOne: {
            filter: { userId, entryId: r.entryId },
            update: {
              $set: {
                fp: r.fp,
                count: r.count,
                checkedAt: r.checkedAt,
                expiresAt: new Date(r.checkedAt.getTime() + keep * 2),
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    },
  };
}

/** Load a user's logins (decrypted server-side, as the vault already does) and run a check. */
export async function runBreachCheckForUser(
  userId: string,
  opts: { force?: boolean; now?: number } = {}
): Promise<BreachRunResult> {
  const { getVaultCollections } = await import("./mongodb");
  const { serializeVaultDoc } = await import("./vault-serializer");
  const { vaultItems } = await getVaultCollections();
  const docs = await vaultItems
    .find({ ownerUserId: userId, $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] })
    .toArray();
  const entries: BreachEntryInput[] = docs
    .map((d) => serializeVaultDoc(d))
    .filter((i) => i.entryType === "login" && i.authType === "password" && i.password)
    .map((i) => ({ id: i.id, password: i.password as string }));

  const cache = await mongoCacheDeps(userId);
  return checkPasswords(entries, {
    fetchRange: hibpFetchRange,
    ...cache,
    force: opts.force,
    now: opts.now,
  });
}

/** Reads the persisted summary from a vault_pin_configs document (defensive against odd shapes). */
export function readStoredBreach(doc: Record<string, unknown> | null): StoredBreachSummaryDTO | null {
  const raw = doc?.lastBreachCheck as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  const checkedAt = raw.checkedAt ? new Date(raw.checkedAt as string | Date) : null;
  if (!checkedAt || Number.isNaN(checkedAt.getTime())) return null;
  const compromised = Array.isArray(raw.compromised)
    ? (raw.compromised as Array<Record<string, unknown>>)
        .filter((c) => typeof c?.id === "string" && Number.isFinite(Number(c.count)))
        .map((c) => ({ id: String(c.id), count: Number(c.count) }))
    : [];
  return {
    checkedAt: checkedAt.toISOString(),
    checkedCount: Number(raw.checkedCount || 0),
    compromised,
    uncheckedCount: Number(raw.uncheckedCount || 0),
    status: raw.status === "partial" ? "partial" : "complete",
  };
}


export const FREQUENCY_MS = { daily: 24 * 3600_000, weekly: 7 * 24 * 3600_000 } as const;
