/**
 * Phase 4 sync engine (pure TypeScript: no React Native, no network, no storage).
 *
 * Everything with side effects is injected, so the behaviour that protects vault data
 * (ordering, retries, conflicts, duplicate prevention, session revocation) is covered
 * by unit tests that run under plain Node (`tests/phase4-sync.test.ts`).
 *
 * Contracts it relies on (all additive, see src/lib/sync.ts on the server):
 *   - PATCH /api/vault/{id} with `baseUpdatedAt` -> 409 { code: "SYNC_CONFLICT", item } if stale
 *   - POST  /api/vault      with `clientRequestId` -> returns the existing entry on a retry
 */
import type { ItemInput, VaultItem } from "../types";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

interface OpBase {
  id: string;
  queuedAt: number;
  /** Failed attempts so far (recoverable failures only). */
  attempts?: number;
  /** Do not try again before this time (ms since epoch). */
  nextAttemptAt?: number;
  lastError?: string;
}

export type SyncOp =
  | (OpBase & { kind: "create"; tempId: string; clientRequestId?: string; body: ItemInput })
  | (OpBase & {
      kind: "update";
      itemId: string;
      body: ItemInput;
      /** updatedAt of the entry when the first of the merged edits was made. null = legacy op (last write wins). */
      baseUpdatedAt?: string | null;
      /** Values the edited fields had before the edit; enables field-level merging. */
      baseValues?: Record<string, unknown>;
    })
  | (OpBase & { kind: "toggleCode"; itemId: string; codeId: string; used: boolean })
  | (OpBase & { kind: "delete"; itemId: string });

export type ConflictKind = "edit" | "deleted" | "rejected";

export interface SyncConflict {
  id: string;
  kind: ConflictKind;
  itemId: string;
  /** Non-secret display name. */
  label: string;
  /** The local edit (may contain secrets; stored only in the encrypted offline store). */
  local: ItemInput;
  /** Fields whose local and server values differ and could not be merged automatically. */
  fields: string[];
  /** Server version at the time of the conflict (for comparison). */
  server: VaultItem | null;
  message?: string;
  createdAt: number;
}

export type FailureKind = "network" | "retry" | "auth" | "locked" | "conflict" | "gone" | "permanent";

export interface SyncApi {
  createItem(body: ItemInput, clientRequestId: string): Promise<{ item?: VaultItem | null }>;
  updateItem(id: string, body: ItemInput, baseUpdatedAt: string | null): Promise<{ item?: VaultItem | null }>;
  toggleCode(id: string, codeId: string, used: boolean): Promise<unknown>;
  deleteItem(id: string): Promise<unknown>;
}

/**
 * Storage the engine runs against. Writes are expressed as functions applied to the CURRENT contents
 * (never "save my copy"), so an edit the user saves while a sync run is in flight cannot be lost.
 * Implementations must apply each mutation atomically (the app serialises them with a mutex).
 */
export interface QueueStore {
  loadQueue(): Promise<SyncOp[]>;
  loadConflicts(): Promise<SyncConflict[]>;
  mutateQueue(fn: (ops: SyncOp[]) => SyncOp[]): Promise<SyncOp[]>;
  mutateConflicts(fn: (c: SyncConflict[]) => SyncConflict[]): Promise<SyncConflict[]>;
}

export interface FailureInfo {
  status: number;
  code?: string;
  message?: string;
  item?: VaultItem | null;
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                    */
/* ------------------------------------------------------------------ */

export function createMutex() {
  let tail: Promise<unknown> = Promise.resolve();
  return function run<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

function stable(v: unknown): string {
  if (v === undefined) return "u";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(",")}}`;
}
export const sameValue = (a: unknown, b: unknown) => stable(a ?? null) === stable(b ?? null);

export const isTempId = (id: string) => id.startsWith("offline_");

/** Deterministic, API-valid idempotency token for an offline-created entry. */
export function clientRequestIdForTemp(tempId: string): string {
  const cleaned = tempId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `c_${cleaned}`.slice(0, 64).padEnd(8, "_");
}

/* ------------------------------------------------------------------ */
/* Failure classification and backoff                                 */
/* ------------------------------------------------------------------ */

export function classifyFailure(f: FailureInfo): FailureKind {
  if (f.status === 0) return "network";
  if (f.status === 401) return "auth";
  if (f.status === 423) return "locked";
  if (f.status === 409 && f.code === "SYNC_CONFLICT") return "conflict";
  if (f.status === 404) return "gone";
  if (f.status === 408 || f.status === 425 || f.status === 429 || (f.status >= 500 && f.status <= 599)) return "retry";
  return "permanent";
}

const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** Exponential backoff with +/-20% jitter; `rand` is injectable for tests. */
export function backoffMs(attempts: number, rand: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts));
  const jitter = 0.8 + rand() * 0.4;
  return Math.round(Math.min(BACKOFF_MAX_MS, exp * jitter));
}

/* ------------------------------------------------------------------ */
/* Queue persistence compatibility                                    */
/* ------------------------------------------------------------------ */

/** Accepts ops written by Phase 1-3 builds (no attempts / clientRequestId / base version). */
export function normalizeOp(raw: SyncOp): SyncOp {
  const base = { ...raw, attempts: raw.attempts ?? 0, nextAttemptAt: raw.nextAttemptAt ?? 0 };
  if (base.kind === "create") return { ...base, clientRequestId: base.clientRequestId ?? clientRequestIdForTemp(base.tempId) };
  if (base.kind === "update") return { ...base, baseUpdatedAt: base.baseUpdatedAt ?? null, baseValues: base.baseValues ?? {} };
  return base;
}

/* ------------------------------------------------------------------ */
/* Applying edits to local items (shared by offline writes + overlay) */
/* ------------------------------------------------------------------ */

export function applyItemPatch(item: VaultItem, body: ItemInput, nowIso: string): VaultItem {
  return {
    ...item,
    ...(body.entryType !== undefined ? { entryType: body.entryType } : {}),
    ...(body.label !== undefined ? { label: body.label || item.appName } : {}),
    ...(body.email !== undefined ? { email: body.email || null } : {}),
    ...(body.username !== undefined ? { username: body.username || null } : {}),
    ...(body.password !== undefined ? { password: body.password || null } : {}),
    ...(body.totpSecret !== undefined ? { totpSecret: body.totpSecret || null } : {}),
    ...(body.notes !== undefined ? { notes: body.notes || null } : {}),
    ...(body.category !== undefined ? { category: body.category } : {}),
    ...(body.favorite !== undefined ? { favorite: body.favorite } : {}),
    ...(body.archived !== undefined ? { archivedAt: body.archived ? nowIso : null } : {}),
    ...(body.hasPasskey !== undefined ? { hasPasskey: body.hasPasskey } : {}),
    ...(body.customFields !== undefined ? { customFields: body.customFields } : {}),
    ...(body.cardDetails !== undefined ? { cardDetails: body.cardDetails } : {}),
    ...(body.tags !== undefined ? { tags: body.tags } : {}),
    ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
    ...(body.noteFormat !== undefined ? { noteFormat: body.noteFormat } : {}),
    updatedAt: nowIso,
  };
}

/** Item value that corresponds to an ItemInput key, for comparisons. `undefined` = not comparable. */
export function itemValueForKey(item: VaultItem, key: string): unknown {
  switch (key) {
    case "archived":
      return Boolean(item.archivedAt);
    case "email":
    case "username":
    case "password":
    case "totpSecret":
    case "notes":
      return (item as unknown as Record<string, unknown>)[key] ?? "";
    case "label":
    case "url":
    case "category":
    case "favorite":
    case "hasPasskey":
    case "customFields":
    case "cardDetails":
    case "tags":
    case "folderId":
    case "noteFormat":
    case "entryType":
    case "authType":
    case "oauthProvider":
    case "oauthProviderDomain":
    case "oauthLinkedItemId":
      return (item as unknown as Record<string, unknown>)[key];
    default:
      return undefined;
  }
}

/** Values the edited fields had before the edit (captured at enqueue time). */
export function captureBaseValues(item: VaultItem | undefined, body: ItemInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!item) return out;
  for (const key of Object.keys(body)) {
    if (key === "baseUpdatedAt" || key === "clientRequestId") continue;
    const v = itemValueForKey(item, key);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

const SECRET_KEYS = new Set(["password", "totpSecret", "notes", "customFields", "cardDetails", "securityCodes"]);
export const isSecretKey = (k: string) => SECRET_KEYS.has(k);

/* ------------------------------------------------------------------ */
/* Enqueue with coalescing                                            */
/* ------------------------------------------------------------------ */

const touches = (op: SyncOp, id: string) =>
  (op.kind === "create" ? op.tempId : op.itemId) === id;

/**
 * Adds an op to the queue, merging with earlier ops for the same entry:
 *  - edit + edit            -> one edit (later values win; the earliest base is kept)
 *  - create + edit          -> create with the edit applied
 *  - create + delete        -> both removed (the entry never reached the server)
 *  - edit(s) + delete       -> just the delete
 * Ops that already failed with a conflict/rejection are never in the queue, so nothing merges into them.
 */
export function enqueueOp(queue: SyncOp[], incoming: SyncOp, locked: ReadonlySet<string> = new Set()): SyncOp[] {
  const op = normalizeOp(incoming);
  // An op that is being sent right now must not absorb new edits: the engine will remove it on success.
  const free = (q: SyncOp) => !locked.has(q.id);

  if (op.kind === "delete") {
    if (isTempId(op.itemId)) {
      const create = queue.find((q) => q.kind === "create" && q.tempId === op.itemId);
      if (create && free(create)) return queue.filter((q) => !touches(q, op.itemId) || !free(q));
    }
    return [...queue.filter((q) => !(q.kind === "update" && q.itemId === op.itemId && free(q))), op];
  }

  if (op.kind === "update") {
    const createIdx = queue.findIndex((q) => q.kind === "create" && q.tempId === op.itemId && free(q));
    if (createIdx >= 0) {
      const create = queue[createIdx] as Extract<SyncOp, { kind: "create" }>;
      const next = queue.slice();
      next[createIdx] = { ...create, body: { ...create.body, ...stripMeta(op.body) } };
      return next;
    }
    const idx = queue.findIndex((q) => q.kind === "update" && q.itemId === op.itemId && (q.attempts ?? 0) === 0 && free(q));
    if (idx >= 0) {
      const prev = queue[idx] as Extract<SyncOp, { kind: "update" }>;
      const baseValues = { ...(op.baseValues ?? {}), ...(prev.baseValues ?? {}) }; // earliest value wins
      const next = queue.slice();
      next[idx] = {
        ...prev,
        body: { ...prev.body, ...stripMeta(op.body) },
        baseValues,
        baseUpdatedAt: prev.baseUpdatedAt ?? op.baseUpdatedAt ?? null,
      };
      return next;
    }
  }
  return [...queue, op];
}

function stripMeta(b: ItemInput): ItemInput {
  const { baseUpdatedAt: _a, clientRequestId: _b, ...rest } = b;
  void _a;
  void _b;
  return rest;
}

/* ------------------------------------------------------------------ */
/* Display overlay: keep pending edits visible after a server refresh */
/* ------------------------------------------------------------------ */

export function applyQueueToItems(serverItems: VaultItem[], queue: SyncOp[], localItems: VaultItem[], nowIso: string): VaultItem[] {
  let out = serverItems.slice();
  for (const op of queue) {
    if (op.kind === "create") {
      if (!out.some((i) => i.id === op.tempId)) {
        const placeholder = localItems.find((i) => i.id === op.tempId);
        if (placeholder) out = [placeholder, ...out];
      }
    } else if (op.kind === "update") {
      out = out.map((i) => (i.id === op.itemId ? applyItemPatch(i, op.body, i.updatedAt || nowIso) : i));
    } else if (op.kind === "toggleCode") {
      out = out.map((i) =>
        i.id !== op.itemId
          ? i
          : { ...i, securityCodes: i.securityCodes.map((sc) => (sc.id === op.codeId ? { ...sc, used: op.used } : sc)) }
      );
    } else if (op.kind === "delete") {
      out = out.filter((i) => i.id !== op.itemId);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Three-way merge                                                    */
/* ------------------------------------------------------------------ */

export interface MergeResult {
  /** Fields that can be applied on top of the server version without losing anything. */
  safe: ItemInput;
  /** Fields changed on both sides to different values. */
  conflicting: string[];
}

export function mergeUpdate(op: Extract<SyncOp, { kind: "update" }>, server: VaultItem): MergeResult {
  const safe: Record<string, unknown> = {};
  const conflicting: string[] = [];
  const baseValues = op.baseValues ?? {};
  for (const [key, local] of Object.entries(stripMeta(op.body))) {
    const serverVal = itemValueForKey(server, key);
    if (serverVal !== undefined && sameValue(serverVal, local)) continue; // already identical
    const hasBase = Object.prototype.hasOwnProperty.call(baseValues, key);
    if (serverVal !== undefined && hasBase && sameValue(serverVal, baseValues[key])) {
      safe[key] = local; // the other device did not touch this field
    } else {
      conflicting.push(key); // changed on both sides (or cannot tell): never guess
    }
  }
  return { safe: safe as ItemInput, conflicting };
}

/* ------------------------------------------------------------------ */
/* Conflict resolution                                                */
/* ------------------------------------------------------------------ */

export type ConflictChoice = "mine" | "server" | "both";

export function itemToInput(item: VaultItem): ItemInput {
  return {
    entryType: item.entryType,
    label: item.label,
    url: item.url,
    authType: item.authType === "oauth" ? "oauth" : "password",
    ...(item.oauthProvider ? { oauthProvider: item.oauthProvider } : {}),
    ...(item.oauthProviderDomain ? { oauthProviderDomain: item.oauthProviderDomain } : {}),
    category: item.category,
    hasPasskey: item.hasPasskey,
    email: item.email ?? "",
    username: item.username ?? "",
    password: item.password ?? "",
    totpSecret: item.totpSecret ?? "",
    notes: item.notes ?? "",
    customFields: item.customFields,
    tags: item.tags,
    folderId: item.folderId ?? null,
    noteFormat: item.noteFormat,
    favorite: item.favorite,
  };
}

/**
 * Turns the user's choice into queue ops. Nothing here deletes data silently:
 *  - mine:   re-send the local edit against the server's current version
 *            (for a remotely deleted entry: create it again)
 *  - server: discard the local edit
 *  - both:   keep the server entry and add the local version as a separate, clearly labelled entry
 */
export function resolveConflict(
  c: SyncConflict,
  choice: ConflictChoice,
  ids: { opId: string; clientRequestId: string; now: number }
): SyncOp[] {
  if (choice === "server") return [];

  if (choice === "mine") {
    if (c.kind === "deleted" || !c.server) {
      const body: ItemInput = { ...c.local };
      delete body.baseUpdatedAt;
      return [{ id: ids.opId, kind: "create", tempId: `offline_${ids.clientRequestId}`, clientRequestId: ids.clientRequestId, body, queuedAt: ids.now, attempts: 0, nextAttemptAt: 0 }];
    }
    return [
      {
        id: ids.opId,
        kind: "update",
        itemId: c.itemId,
        body: stripMeta(c.local),
        baseUpdatedAt: c.server.updatedAt,
        baseValues: captureBaseValues(c.server, c.local),
        queuedAt: ids.now,
        attempts: 0,
        nextAttemptAt: 0,
      },
    ];
  }

  // both
  const baseInput = c.server ? itemToInput(c.server) : ({} as ItemInput);
  const body: ItemInput = { ...baseInput, ...stripMeta(c.local) };
  body.label = `${(body.label || c.label || "Entry").slice(0, 60)} (my edit)`;
  return [{ id: ids.opId, kind: "create", tempId: `offline_${ids.clientRequestId}`, clientRequestId: ids.clientRequestId, body, queuedAt: ids.now, attempts: 0, nextAttemptAt: 0 }];
}

/** At most one open conflict per entry and kind: a newer one replaces the older, merging local fields. */
export function addConflict(list: SyncConflict[], c: SyncConflict): SyncConflict[] {
  const prior = list.find((x) => x.itemId === c.itemId && x.kind === c.kind);
  if (!prior) return [...list, c];
  const merged: SyncConflict = {
    ...c,
    local: { ...prior.local, ...c.local },
    fields: Array.from(new Set([...prior.fields, ...c.fields])),
    createdAt: prior.createdAt,
  };
  return list.map((x) => (x === prior ? merged : x));
}

/* ------------------------------------------------------------------ */
/* Queue processing                                                   */
/* ------------------------------------------------------------------ */

export type RunAbort = "offline" | "auth" | "locked" | "session-ended" | null;

export interface RunResult {
  sent: number;
  remaining: number;
  conflicts: number;
  aborted: RunAbort;
  /** Earliest time a retry is due (ms since epoch), if anything is waiting. */
  nextAttemptAt: number | null;
  /** Server version of each entry written during this run (to refresh local state). */
  updated: Record<string, VaultItem>;
  /** tempId -> server id for entries created during this run. */
  created: Record<string, string>;
}

export interface RunDeps {
  api: SyncApi;
  store: QueueStore;
  now: () => number;
  /** False once the session was revoked or signed out: nothing may be sent. */
  isSessionActive: () => boolean;
  rand?: () => number;
  newId: () => string;
  /** Ignore nextAttemptAt (manual "Retry now"). */
  force?: boolean;
  /** Called with the id of the op being sent (and null afterwards) so new edits are not merged into it. */
  onInFlight?: (opId: string | null) => void;
}

const MAX_AUTO_MERGE_ROUNDS = 3;

export async function runQueue(deps: RunDeps): Promise<RunResult> {
  const { api, store, now, isSessionActive } = deps;
  let queue = (await store.loadQueue()).map(normalizeOp);
  const result: RunResult = { sent: 0, remaining: queue.length, conflicts: 0, aborted: null, nextAttemptAt: null, updated: {}, created: {} };
  const blocked = new Set<string>(); // entries with an earlier unfinished op: keep order per entry

  // Every change is applied to our working copy AND recorded as a function, then replayed on the
  // current stored queue: ops the user added while we were sending are preserved.
  let pendingQ: Array<(q: SyncOp[]) => SyncOp[]> = [];
  let pendingC: Array<(c: SyncConflict[]) => SyncConflict[]> = [];
  const mutQ = (f: (q: SyncOp[]) => SyncOp[]) => { queue = f(queue); pendingQ.push(f); };
  const mutC = (f: (c: SyncConflict[]) => SyncConflict[]) => { pendingC.push(f); };
  const persist = async () => {
    const q = pendingQ, c = pendingC;
    pendingQ = []; pendingC = [];
    if (c.length) await store.mutateConflicts((x) => c.reduce((a, f) => f(a), x));
    if (q.length) await store.mutateQueue((x) => q.reduce((a, f) => f(a), x));
  };
  const idOf = (op: SyncOp) => (op.kind === "create" ? op.tempId : op.itemId);
  const replaceOp = (opId: string, next: SyncOp | null) =>
    mutQ((q) => q.flatMap((o) => (o.id === opId ? (next ? [next] : []) : [o])));
  // Later ops that point at a temp id must follow the entry to its real id (persisted right away).
  const remap = (tempId: string, realId: string) =>
    mutQ((q) => q.map((o) => (o.kind !== "create" && o.itemId === tempId ? ({ ...o, itemId: realId } as SyncOp) : o)));
  const rebase = (itemId: string, updatedAt: string) =>
    mutQ((q) => q.map((o) => (o.kind === "update" && o.itemId === itemId && o.baseUpdatedAt ? { ...o, baseUpdatedAt: updatedAt } : o)));
  const park = (c: SyncConflict) => mutC((list) => addConflict(list, c));

  const snapshot = queue.slice();
  for (const original of snapshot) {
    let op = queue.find((q) => q.id === original.id);
    if (!op) continue; // removed by an earlier step
    const entryId = idOf(op);

    if (!isSessionActive()) { result.aborted = "session-ended"; break; }
    if (blocked.has(entryId)) continue;
    if (!deps.force && (op.nextAttemptAt ?? 0) > now()) {
      blocked.add(entryId);
      result.nextAttemptAt = Math.min(result.nextAttemptAt ?? Infinity, op.nextAttemptAt ?? 0);
      continue;
    }

    let rounds = 0;
    for (;;) {
      let succeeded = false;
      deps.onInFlight?.(op.id);
      try {
        if (op.kind === "create") {
          const res = await api.createItem(op.body, op.clientRequestId || clientRequestIdForTemp(op.tempId));
          const realId = res?.item?.id;
          replaceOp(op.id, null);
          if (realId) {
            remap(op.tempId, realId);
            result.created[op.tempId] = realId;
            if (res.item) result.updated[realId] = res.item;
          }
        } else if (op.kind === "update") {
          if (isTempId(op.itemId)) { blocked.add(entryId); break; } // create has not succeeded yet
          const res = await api.updateItem(op.itemId, stripMeta(op.body), op.baseUpdatedAt ?? null);
          replaceOp(op.id, null);
          if (res?.item) {
            result.updated[op.itemId] = res.item;
            rebase(op.itemId, res.item.updatedAt);
          }
        } else if (op.kind === "toggleCode") {
          if (isTempId(op.itemId)) { blocked.add(entryId); break; }
          await api.toggleCode(op.itemId, op.codeId, op.used);
          replaceOp(op.id, null);
        } else {
          if (isTempId(op.itemId)) { blocked.add(entryId); break; }
          await api.deleteItem(op.itemId);
          replaceOp(op.id, null);
        }
        succeeded = true;
      } catch (e) {
        const f = failureFrom(e);
        const kind = classifyFailure(f);

        if (kind === "network") {
          const attempts = (op.attempts ?? 0) + 1;
          const due = now() + backoffMs(attempts, deps.rand);
          replaceOp(op.id, { ...op, attempts, nextAttemptAt: due, lastError: f.message });
          result.nextAttemptAt = Math.min(result.nextAttemptAt ?? Infinity, due);
          result.aborted = "offline";
          await persist();
          break;
        }
        if (kind === "auth") { result.aborted = "auth"; break; }
        if (kind === "locked") { result.aborted = "locked"; break; }

        if (kind === "retry") {
          const attempts = (op.attempts ?? 0) + 1;
          const due = now() + backoffMs(attempts, deps.rand);
          replaceOp(op.id, { ...op, attempts, nextAttemptAt: due, lastError: f.message });
          result.nextAttemptAt = Math.min(result.nextAttemptAt ?? Infinity, due);
          blocked.add(entryId);
          await persist();
          break;
        }

        if (kind === "conflict" && op.kind === "update") {
          const server = f.item ?? null;
          if (server && rounds < MAX_AUTO_MERGE_ROUNDS) {
            rounds++;
            const merged = mergeUpdate(op, server);
            if (merged.conflicting.length === 0) {
              if (Object.keys(merged.safe).length === 0) {
                replaceOp(op.id, null); // the server already has exactly these values
                result.updated[op.itemId] = server;
                rebase(op.itemId, server.updatedAt);
                await persist();
                break;
              }
              const retryOp: SyncOp = { ...op, body: merged.safe, baseUpdatedAt: server.updatedAt, baseValues: captureBaseValues(server, merged.safe) };
              replaceOp(op.id, retryOp);
              op = retryOp;
              continue; // re-send once, now based on the server's version
            }
            park({
              id: `cf_${deps.newId()}`,
              kind: "edit",
              itemId: op.itemId,
              label: server.label || server.appName || "Entry",
              local: stripMeta(op.body),
              fields: merged.conflicting,
              server,
              createdAt: now(),
            });
            replaceOp(op.id, null);
            blocked.add(entryId);
            result.updated[op.itemId] = server;
            await persist();
            break;
          }
          // Could not merge safely: park for the user instead of looping.
          park({
            id: `cf_${deps.newId()}`, kind: "edit", itemId: op.itemId, label: server?.label || "Entry", local: stripMeta(op.body),
            fields: Object.keys(stripMeta(op.body)), server, createdAt: now(),
          });
          replaceOp(op.id, null);
          blocked.add(entryId);
          await persist();
          break;
        }

        if (kind === "gone") {
          if (op.kind === "delete" || op.kind === "toggleCode") { replaceOp(op.id, null); await persist(); break; } // nothing left to do
          if (op.kind === "update") {
            park({
              id: `cf_${deps.newId()}`, kind: "deleted", itemId: op.itemId, label: "Deleted entry", local: stripMeta(op.body),
              fields: Object.keys(stripMeta(op.body)), server: null, message: "This entry was deleted on another device.", createdAt: now(),
            });
            replaceOp(op.id, null);
            blocked.add(entryId);
            await persist();
            break;
          }
        }

        // Permanent rejection (validation etc.): never drop silently.
        if (op.kind === "create" || op.kind === "update") {
          park({
            id: `cf_${deps.newId()}`, kind: "rejected", itemId: idOf(op), label: op.body.label || "Entry",
            local: stripMeta(op.body), fields: Object.keys(stripMeta(op.body)), server: null,
            message: f.message || "The server rejected this change.", createdAt: now(),
          });
        }
        replaceOp(op.id, null);
        blocked.add(entryId);
        await persist();
        break;
      } finally {
        deps.onInFlight?.(null);
      }
      if (succeeded) {
        // Outside the try on purpose: a storage error here is NOT a failed send and must not
        // be classified as one. Persisting after EVERY op means a crash cannot replay a sent op.
        result.sent++;
        await persist();
        break;
      }
    }
    if (result.aborted) break;
  }

  await persist();
  result.remaining = (await store.loadQueue()).length;
  result.conflicts = (await store.loadConflicts()).length;
  if (result.remaining === 0) result.nextAttemptAt = null;
  return result;
}

function failureFrom(e: unknown): FailureInfo {
  const err = e as { status?: number; message?: string; data?: { code?: string; item?: VaultItem | null } | null };
  return {
    status: typeof err?.status === "number" ? err.status : 0,
    code: err?.data?.code,
    message: err?.message,
    item: err?.data?.item ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Status shown to the user                                           */
/* ------------------------------------------------------------------ */

export type SyncState = "revoked" | "offline" | "conflict" | "error" | "retrying" | "syncing" | "pending" | "synced";

export interface SyncStatus {
  state: SyncState;
  label: string;
  detail: string;
  tone: "ok" | "info" | "warn" | "danger";
}

export function deriveSyncStatus(i: {
  offline: boolean;
  syncing: boolean;
  queue: SyncOp[];
  conflicts: SyncConflict[];
  sessionEnded: boolean;
  lastError: string | null;
  lastSyncedAt: number | null;
  now: number;
}): SyncStatus {
  const pending = i.queue.length;
  const retrying = i.queue.filter((o) => (o.attempts ?? 0) > 0).length;
  const ago = i.lastSyncedAt ? `Last synced ${relTime(i.now - i.lastSyncedAt)}` : "Not synced yet";
  if (i.sessionEnded) return { state: "revoked", label: "Signed out", detail: "This session was ended. Sign in again to sync.", tone: "danger" };
  if (i.conflicts.length > 0)
    return { state: "conflict", label: `${i.conflicts.length} change${i.conflicts.length === 1 ? "" : "s"} need review`, detail: "The same entry was edited on two devices. Nothing was overwritten.", tone: "warn" };
  if (i.offline)
    return { state: "offline", label: "Offline", detail: pending > 0 ? `${pending} change${pending === 1 ? "" : "s"} saved on this device, waiting for a connection.` : "Viewing your encrypted offline copy.", tone: "warn" };
  if (i.syncing) return { state: "syncing", label: "Syncing…", detail: pending > 0 ? `${pending} change${pending === 1 ? "" : "s"} to send` : "Checking for updates", tone: "info" };
  if (retrying > 0)
    return { state: "retrying", label: "Will retry automatically", detail: i.lastError ? `${i.lastError}` : `${retrying} change${retrying === 1 ? "" : "s"} could not be sent yet.`, tone: "warn" };
  if (i.lastError && pending > 0) return { state: "error", label: "Sync problem", detail: i.lastError, tone: "danger" };
  if (pending > 0) return { state: "pending", label: `${pending} change${pending === 1 ? "" : "s"} waiting`, detail: "Will sync shortly.", tone: "info" };
  if (i.lastError) return { state: "error", label: "Couldn’t refresh", detail: i.lastError, tone: "danger" };
  return { state: "synced", label: "Up to date", detail: ago, tone: "ok" };
}

export function relTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}
