/**
 * Phase 4: cross-device sync primitives (server side).
 *
 * Two small, backwards-compatible additions to the existing vault API:
 *
 *  1. Optimistic concurrency for updates. A client MAY send `baseUpdatedAt`
 *     (the `updatedAt` it last saw for the entry) with PATCH /api/vault/{id}.
 *     If the stored entry has changed since, the server answers
 *     `409 { code: "SYNC_CONFLICT", item }` and writes nothing, so a stale
 *     device can never silently overwrite a newer edit. The check is part of the
 *     write itself (the update filter contains the expected `updatedAt`), so two
 *     simultaneous writers cannot both win. Clients that do not send the field
 *     (older apps) keep the previous last-write-wins behaviour.
 *
 *  2. Idempotent creates. A client MAY send `clientRequestId` with
 *     POST /api/vault. Retrying the same request (for example after a timeout
 *     where the first attempt actually succeeded) returns the entry that was
 *     already created instead of inserting a duplicate.
 *
 * Neither field is encrypted or sensitive; both are opaque, validated tokens.
 */

export const SYNC_CONFLICT_CODE = "SYNC_CONFLICT" as const;
export const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type BaseVersionCheck =
  | { kind: "none" } // client did not send a base version: legacy behaviour
  | { kind: "invalid" }
  | { kind: "fresh"; base: Date }
  | { kind: "stale"; base: Date };

function toTime(v: unknown): number | null {
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof v === "string" || typeof v === "number") {
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** Compares the client's base version with the stored `updatedAt` (millisecond precision). */
export function checkBaseVersion(storedUpdatedAt: unknown, baseUpdatedAt: unknown): BaseVersionCheck {
  if (baseUpdatedAt === undefined || baseUpdatedAt === null || baseUpdatedAt === "") return { kind: "none" };
  const baseMs = toTime(baseUpdatedAt);
  if (baseMs === null) return { kind: "invalid" };
  const base = new Date(baseMs);
  const storedMs = toTime(storedUpdatedAt);
  // Legacy documents without updatedAt cannot be compared: do not block the write.
  if (storedMs === null) return { kind: "fresh", base };
  return storedMs === baseMs ? { kind: "fresh", base } : { kind: "stale", base };
}

export function isValidClientRequestId(v: unknown): v is string {
  return typeof v === "string" && CLIENT_REQUEST_ID_PATTERN.test(v);
}

let indexesReady: Promise<void> | null = null;

/**
 * Unique (owner, clientRequestId) index so that two concurrent retries cannot
 * both insert. Partial: entries without a clientRequestId are unaffected.
 * Failure is non-fatal: the lookup before insert still prevents sequential duplicates.
 */
export function ensureSyncIndexes(items: {
  createIndex: (spec: Record<string, 1 | -1>, opts?: Record<string, unknown>) => Promise<unknown>;
}): Promise<void> {
  if (!indexesReady) {
    indexesReady = items
      .createIndex(
        { ownerUserId: 1, clientRequestId: 1 },
        {
          name: "vault_items_owner_client_request",
          unique: true,
          partialFilterExpression: { clientRequestId: { $type: "string" } },
        }
      )
      .then(() => undefined)
      .catch(() => {
        indexesReady = null; // retry on a later request
      });
  }
  return indexesReady;
}

export function __resetSyncIndexesForTests() {
  indexesReady = null;
}

export function isDuplicateKeyError(e: unknown): boolean {
  return Boolean(e && typeof e === "object" && (e as { code?: unknown }).code === 11000);
}
