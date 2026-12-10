import test from "node:test";
import assert from "node:assert/strict";
import {
  addConflict,
  applyQueueToItems,
  backoffMs,
  classifyFailure,
  clientRequestIdForTemp,
  createMutex,
  deriveSyncStatus,
  enqueueOp,
  mergeUpdate,
  normalizeOp,
  resolveConflict,
  runQueue,
  type QueueStore,
  type SyncApi,
  type SyncConflict,
  type SyncOp,
} from "../mobile/src/lib/sync-engine";
import { CLIENT_REQUEST_ID_PATTERN, checkBaseVersion, isValidClientRequestId } from "../src/lib/sync";

/* ---------- fakes ---------- */

class ApiErr extends Error {
  constructor(message: string, public status: number, public data: any = null) { super(message); }
}

function item(over: Record<string, any> = {}): any {
  return {
    id: "srv1", entryType: "login", domainKey: "example.com", appName: "Example", label: "Example", url: "https://example.com",
    authType: "password", oauthProvider: null, oauthProviderDomain: null, oauthLinkedItemId: null, category: "personal", hasPasskey: false,
    email: "me@example.com", username: "me", password: "pw1", totpSecret: null, securityCodes: [], customFields: [], cardDetails: null,
    tags: [], folderId: null, noteFormat: "plain", passwordHistory: [], notes: null, favorite: false, decryptionStatus: "ok",
    updatedAt: "2026-01-01T00:00:00.000Z", ...over,
  };
}

function memStore(ops: SyncOp[] = [], conflicts: SyncConflict[] = []) {
  const s = { ops, conflicts, saves: 0 };
  const store: QueueStore = {
    async loadQueue() { return structuredClone(s.ops); },
    async loadConflicts() { return structuredClone(s.conflicts); },
    async mutateQueue(fn) { s.ops = structuredClone(fn(structuredClone(s.ops))); s.saves++; return s.ops; },
    async mutateConflicts(fn) { s.conflicts = structuredClone(fn(structuredClone(s.conflicts))); return s.conflicts; },
  };
  return { s, store };
}

/** A tiny server that implements the Phase 4 contract: version check + idempotent create. */
function fakeServer() {
  const items = new Map<string, any>();
  const byRequest = new Map<string, string>();
  let clock = 1000;
  let n = 0;
  const bump = () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ++clock)).toISOString();
  const calls: string[] = [];
  const api: SyncApi = {
    async createItem(body, clientRequestId) {
      calls.push(`create:${clientRequestId}`);
      const prior = byRequest.get(clientRequestId);
      if (prior) return { item: items.get(prior) };
      const id = `srv${++n}`;
      const it = item({ id, ...body, label: body.label || "x", updatedAt: bump() });
      items.set(id, it);
      byRequest.set(clientRequestId, id);
      return { item: it };
    },
    async updateItem(id, body, base) {
      calls.push(`update:${id}`);
      const cur = items.get(id);
      if (!cur) throw new ApiErr("Entry not found.", 404, null);
      if (base !== null && cur.updatedAt !== base) throw new ApiErr("changed", 409, { code: "SYNC_CONFLICT", item: structuredClone(cur) });
      const next = { ...cur, ...body, updatedAt: bump() };
      delete next.baseUpdatedAt;
      items.set(id, next);
      return { item: next };
    },
    async toggleCode() { calls.push("toggle"); return {}; },
    async deleteItem(id) { calls.push(`delete:${id}`); if (!items.has(id)) throw new ApiErr("nf", 404); items.delete(id); return {}; },
  };
  return { items, api, calls, bump };
}

let idc = 0;
const deps = (api: SyncApi, store: QueueStore, over: Record<string, any> = {}) => ({
  api, store, now: () => 10_000, isSessionActive: () => true, rand: () => 0.5, newId: () => String(++idc), ...over,
});

const upd = (itemId: string, body: any, baseUpdatedAt: string | null, baseValues: any = {}, id = `u${++idc}`): SyncOp =>
  ({ id, kind: "update", itemId, body, baseUpdatedAt, baseValues, queuedAt: 1, attempts: 0, nextAttemptAt: 0 });

/* ---------- classification / backoff ---------- */

test("failures are classified so that data is never dropped by mistake", () => {
  assert.equal(classifyFailure({ status: 0 }), "network");
  assert.equal(classifyFailure({ status: 503 }), "retry");
  assert.equal(classifyFailure({ status: 429 }), "retry");
  assert.equal(classifyFailure({ status: 401 }), "auth");
  assert.equal(classifyFailure({ status: 423 }), "locked");
  assert.equal(classifyFailure({ status: 409, code: "SYNC_CONFLICT" }), "conflict");
  assert.equal(classifyFailure({ status: 409, code: "OTHER" }), "permanent");
  assert.equal(classifyFailure({ status: 404 }), "gone");
  assert.equal(classifyFailure({ status: 400 }), "permanent");
});

test("backoff grows, is capped, and jitter stays within +/-20%", () => {
  assert.ok(backoffMs(1, () => 0.5) > backoffMs(0, () => 0.5));
  assert.ok(backoffMs(50, () => 1) <= 5 * 60_000);
  const lo = backoffMs(3, () => 0), hi = backoffMs(3, () => 1);
  assert.ok(lo >= 0.8 * 16_000 - 1 && hi <= 1.2 * 16_000 + 1);
});

/* ---------- enqueue / coalescing ---------- */

test("edit + edit merge into one op that keeps the earliest base values", () => {
  let q: SyncOp[] = [];
  q = enqueueOp(q, upd("a", { label: "B" }, "T1", { label: "A" }));
  q = enqueueOp(q, upd("a", { label: "C", notes: "n" }, "T1", { label: "B", notes: "" }));
  assert.equal(q.length, 1);
  const op = q[0] as any;
  assert.deepEqual(op.body, { label: "C", notes: "n" });
  assert.deepEqual(op.baseValues, { label: "A", notes: "" });
  assert.equal(op.baseUpdatedAt, "T1");
});

test("create + edit folds into the create; create + delete cancels both", () => {
  const create: SyncOp = { id: "c1", kind: "create", tempId: "offline_x1", body: { label: "N" }, queuedAt: 1 };
  let q = enqueueOp([], create);
  q = enqueueOp(q, upd("offline_x1", { label: "N2" }, null));
  assert.equal(q.length, 1);
  assert.equal((q[0] as any).body.label, "N2");
  q = enqueueOp(q, { id: "d1", kind: "delete", itemId: "offline_x1", queuedAt: 2 });
  assert.equal(q.length, 0);
});

test("edits before a delete are dropped, the delete stays", () => {
  let q = enqueueOp([], upd("a", { label: "B" }, "T1"));
  q = enqueueOp(q, { id: "d", kind: "delete", itemId: "a", queuedAt: 2 });
  assert.deepEqual(q.map((o) => o.kind), ["delete"]);
});

test("ops from older app versions are upgraded without losing fields", () => {
  const legacy = { id: "o", kind: "create", tempId: "offline_123_ab", body: { label: "L" }, queuedAt: 1 } as SyncOp;
  const n = normalizeOp(legacy) as any;
  assert.equal(n.attempts, 0);
  assert.match(n.clientRequestId, CLIENT_REQUEST_ID_PATTERN);
  const legacyUpdate = normalizeOp({ id: "u", kind: "update", itemId: "a", body: {}, queuedAt: 1 } as SyncOp) as any;
  assert.equal(legacyUpdate.baseUpdatedAt, null); // legacy = last write wins, as before
});

/* ---------- running the queue ---------- */

test("offline create then edit: the edit follows the entry to its real id", async () => {
  const srv = fakeServer();
  const { s, store } = memStore();
  let q = enqueueOp([], { id: "c", kind: "create", tempId: "offline_t1", body: { label: "Work" }, queuedAt: 1 });
  q = enqueueOp(q, { id: "t", kind: "toggleCode", itemId: "offline_t1", codeId: "k", used: true, queuedAt: 2 });
  s.ops = q;
  const r = await runQueue(deps(srv.api, store));
  assert.equal(r.aborted, null);
  assert.equal(s.ops.length, 0);
  assert.equal(r.created["offline_t1"], "srv1");
  assert.deepEqual(srv.calls, [`create:${clientRequestIdForTemp("offline_t1")}`, "toggle"]);
});

test("a failed create no longer silently drops later edits of that entry (Phase 3 bug)", async () => {
  const api: SyncApi = {
    async createItem() { throw new ApiErr("down", 503); },
    async updateItem() { throw new Error("must not be called"); },
    async toggleCode() { throw new Error("must not be called"); },
    async deleteItem() { throw new Error("must not be called"); },
  };
  const { s, store } = memStore([
    { id: "c", kind: "create", tempId: "offline_t1", body: { label: "Work" }, queuedAt: 1 },
    { id: "t", kind: "toggleCode", itemId: "offline_t1", codeId: "k", used: true, queuedAt: 2 },
  ]);
  const r = await runQueue(deps(api, store));
  assert.equal(r.remaining, 2, "both ops must still be queued");
  assert.ok(r.nextAttemptAt && r.nextAttemptAt > 10_000);
  assert.equal(s.ops.length, 2);
});

test("a retry after a lost response does not create a duplicate", async () => {
  const srv = fakeServer();
  // First attempt: the server creates the entry but the response is lost (network error).
  let lose = true;
  const flaky: SyncApi = {
    ...srv.api,
    async createItem(b, id) {
      const res = await srv.api.createItem(b, id);
      if (lose) { lose = false; throw new ApiErr("No connection", 0); }
      return res;
    },
  };
  const { s, store } = memStore([{ id: "c", kind: "create", tempId: "offline_t9", body: { label: "Once" }, queuedAt: 1 }]);
  const r1 = await runQueue(deps(flaky, store));
  assert.equal(r1.aborted, "offline");
  assert.equal(s.ops.length, 1);
  const r2 = await runQueue(deps(flaky, store, { now: () => 10_000_000 }));
  assert.equal(r2.aborted, null);
  assert.equal(s.ops.length, 0);
  assert.equal(srv.items.size, 1, "exactly one entry on the server");
});

test("queue is persisted after every op, so a crash cannot replay a sent op", async () => {
  const srv = fakeServer();
  srv.items.set("a", item({ id: "a", updatedAt: "T0" }));
  srv.items.set("b", item({ id: "b", updatedAt: "T0" }));
  const { s, store } = memStore([upd("a", { label: "A2" }, "T0", { label: "Example" }), upd("b", { label: "B2" }, "T0", { label: "Example" })]);
  // Simulate the process being killed while the second write to storage happens.
  let saves = 0;
  const killable: QueueStore = { ...store, async mutateQueue(fn) { if (++saves === 2) throw new Error("process killed"); return store.mutateQueue(fn); } };
  await assert.rejects(() => runQueue(deps(srv.api, killable)), /process killed/);
  assert.equal(s.ops.length, 1, "op 'a' was already removed from storage after it succeeded");
  assert.equal((s.ops[0] as any).itemId, "b");
  // Restart: only 'b' is sent; 'a' is never replayed.
  srv.calls.length = 0;
  await runQueue(deps(srv.api, store));
  assert.deepEqual(srv.calls, ["update:b"]);
});

test("an unexpected exception is treated as recoverable: the change stays queued", async () => {
  const api: SyncApi = { async createItem() { return {}; }, async updateItem() { throw new TypeError("boom"); }, async toggleCode() { return {}; }, async deleteItem() { return {}; } };
  const { s, store } = memStore([upd("a", { label: "x" }, null)]);
  const r = await runQueue(deps(api, store));
  assert.equal(r.aborted, "offline");
  assert.equal(s.ops.length, 1);
});

test("recoverable server errors back off; the op is retried when due, or at once when forced", async () => {
  let fail = true;
  const calls: string[] = [];
  const api: SyncApi = {
    async createItem() { return {}; },
    async updateItem(id) { calls.push(id); if (fail) throw new ApiErr("busy", 503); return { item: item({ id }) }; },
    async toggleCode() { return {}; }, async deleteItem() { return {}; },
  };
  const { s, store } = memStore([upd("a", { label: "x" }, null)]);
  await runQueue(deps(api, store, { now: () => 1000 }));
  const due = (s.ops[0] as any).nextAttemptAt;
  assert.ok(due > 1000);
  await runQueue(deps(api, store, { now: () => 1001 })); // not due yet
  assert.equal(calls.length, 1);
  fail = false;
  await runQueue(deps(api, store, { now: () => 1001, force: true }));
  assert.equal(calls.length, 2);
  assert.equal(s.ops.length, 0);
});

test("other entries keep syncing while one entry is waiting to retry, and per-entry order is preserved", async () => {
  const sentIds: string[] = [];
  const api: SyncApi = {
    async createItem() { return {}; },
    async updateItem(id) { if (id === "a") throw new ApiErr("busy", 503); sentIds.push(id); return { item: item({ id }) }; },
    async toggleCode(id) { sentIds.push(`toggle:${id}`); return {}; }, async deleteItem() { return {}; },
  };
  const { s, store } = memStore([
    upd("a", { label: "x" }, null),
    { id: "t", kind: "toggleCode", itemId: "a", codeId: "k", used: true, queuedAt: 2 },
    upd("b", { label: "y" }, null),
  ]);
  await runQueue(deps(api, store));
  assert.deepEqual(sentIds, ["b"], "toggle on 'a' must wait behind the failed edit of 'a'");
  assert.equal(s.ops.length, 2);
});

/* ---------- revoked sessions ---------- */

test("a revoked session (401) stops the run and nothing further is sent", async () => {
  const sent: string[] = [];
  const api: SyncApi = {
    async createItem() { return {}; },
    async updateItem(id) { sent.push(id); throw new ApiErr("Unauthorized", 401); },
    async toggleCode() { sent.push("t"); return {}; }, async deleteItem() { sent.push("d"); return {}; },
  };
  const { store } = memStore([upd("a", { label: "x" }, null), upd("b", { label: "y" }, null)]);
  const r = await runQueue(deps(api, store));
  assert.equal(r.aborted, "auth");
  assert.deepEqual(sent, ["a"]);
});

test("once the session is gone the engine sends nothing at all", async () => {
  const srv = fakeServer();
  const { store } = memStore([upd("a", { label: "x" }, null)]);
  const r = await runQueue(deps(srv.api, store, { isSessionActive: () => false }));
  assert.equal(r.aborted, "session-ended");
  assert.equal(srv.calls.length, 0);
});

test("a locked vault (423) pauses the queue without losing it", async () => {
  const api: SyncApi = { async createItem() { return {}; }, async updateItem() { throw new ApiErr("locked", 423); }, async toggleCode() { return {}; }, async deleteItem() { return {}; } };
  const { s, store } = memStore([upd("a", { label: "x" }, null)]);
  const r = await runQueue(deps(api, store));
  assert.equal(r.aborted, "locked");
  assert.equal(s.ops.length, 1);
});

/* ---------- conflicts ---------- */

test("simultaneous edits of DIFFERENT fields on two devices both survive", async () => {
  const srv = fakeServer();
  srv.items.set("a", item({ id: "a", updatedAt: "2026-01-01T00:00:00.000Z" }));
  // Device B (web) changes the notes first.
  await srv.api.updateItem("a", { notes: "from web" }, "2026-01-01T00:00:00.000Z");
  // Device A (phone, offline) changed the label from the older version.
  const { s, store } = memStore([upd("a", { label: "From phone" }, "2026-01-01T00:00:00.000Z", { label: "Example" })]);
  const r = await runQueue(deps(srv.api, store));
  assert.equal(r.aborted, null);
  assert.equal(s.ops.length, 0);
  assert.equal(s.conflicts.length, 0);
  const final = srv.items.get("a");
  assert.equal(final.label, "From phone");
  assert.equal(final.notes, "from web");
});

test("simultaneous edits of the SAME field are parked for review and nothing is overwritten", async () => {
  const srv = fakeServer();
  srv.items.set("a", item({ id: "a", updatedAt: "2026-01-01T00:00:00.000Z" }));
  await srv.api.updateItem("a", { password: "web-pw" }, "2026-01-01T00:00:00.000Z");
  const { s, store } = memStore([upd("a", { password: "phone-pw" }, "2026-01-01T00:00:00.000Z", { password: "pw1" })]);
  const r = await runQueue(deps(srv.api, store));
  assert.equal(s.ops.length, 0);
  assert.equal(s.conflicts.length, 1);
  assert.deepEqual(s.conflicts[0].fields, ["password"]);
  assert.equal(s.conflicts[0].local.password, "phone-pw", "the local value is preserved");
  assert.equal(srv.items.get("a").password, "web-pw", "the server value is untouched");
  assert.equal(r.conflicts, 1);
});

test("when both devices made the same change there is no conflict and no write", async () => {
  const srv = fakeServer();
  srv.items.set("a", item({ id: "a", updatedAt: "T0" }));
  await srv.api.updateItem("a", { favorite: true }, "T0");
  const { s, store } = memStore([upd("a", { favorite: true }, "T0", { favorite: false })]);
  await runQueue(deps(srv.api, store));
  assert.equal(s.conflicts.length, 0);
  assert.equal(s.ops.length, 0);
});

test("later edits to a conflicted entry wait until the conflict is resolved", async () => {
  const srv = fakeServer();
  srv.items.set("a", item({ id: "a", updatedAt: "T0" }));
  await srv.api.updateItem("a", { password: "web" }, "T0");
  const { s, store } = memStore([
    upd("a", { password: "phone" }, "T0", { password: "pw1" }),
    upd("a", { notes: "later" }, "T0", { notes: "" }),
  ]);
  // The two ops share an entry but were not coalesced (second has attempts>0 in this scenario).
  (s.ops[0] as any).attempts = 1;
  await runQueue(deps(srv.api, store, { force: true }));
  assert.equal(s.conflicts.length, 1);
  assert.equal(s.ops.length, 1, "the later edit is kept, not applied out of order");
});

test("choosing 'keep mine' re-sends against the server version; 'server' discards; 'both' adds a labelled copy", () => {
  const server = item({ id: "a", updatedAt: "T9", label: "Srv" });
  const c: SyncConflict = { id: "cf", kind: "edit", itemId: "a", label: "Srv", local: { password: "phone" }, fields: ["password"], server, createdAt: 1 };
  const ids = { opId: "op", clientRequestId: "req_123456", now: 5 };
  const mine = resolveConflict(c, "mine", ids)[0] as any;
  assert.equal(mine.kind, "update");
  assert.equal(mine.baseUpdatedAt, "T9");
  assert.deepEqual(mine.body, { password: "phone" });
  assert.deepEqual(resolveConflict(c, "server", ids), []);
  const both = resolveConflict(c, "both", ids)[0] as any;
  assert.equal(both.kind, "create");
  assert.equal(both.body.password, "phone");
  assert.match(both.body.label, /\(my edit\)$/);
  assert.match(both.clientRequestId, CLIENT_REQUEST_ID_PATTERN);
});

test("an edit of an entry deleted elsewhere is kept as a 'deleted' conflict and can be recreated", async () => {
  const srv = fakeServer();
  const { s, store } = memStore([upd("gone", { label: "Mine" }, "T0", { label: "Old" })]);
  await runQueue(deps(srv.api, store));
  assert.equal(s.conflicts[0].kind, "deleted");
  const recreate = resolveConflict(s.conflicts[0], "mine", { opId: "o", clientRequestId: "req_abcdefgh", now: 1 })[0] as any;
  assert.equal(recreate.kind, "create");
  assert.equal(recreate.body.label, "Mine");
});

test("a deletion of something already deleted elsewhere is simply done", async () => {
  const srv = fakeServer();
  const { s, store } = memStore([{ id: "d", kind: "delete", itemId: "gone", queuedAt: 1 }]);
  await runQueue(deps(srv.api, store));
  assert.equal(s.ops.length, 0);
  assert.equal(s.conflicts.length, 0);
});

test("a change the server rejects (400) is surfaced, never silently dropped", async () => {
  const api: SyncApi = { async createItem() { throw new ApiErr("Please enter a valid website URL.", 400); }, async updateItem() { return {}; }, async toggleCode() { return {}; }, async deleteItem() { return {}; } };
  const { s, store } = memStore([{ id: "c", kind: "create", tempId: "offline_z", body: { label: "Bad", url: "???" }, queuedAt: 1 }]);
  await runQueue(deps(api, store));
  assert.equal(s.ops.length, 0);
  assert.equal(s.conflicts.length, 1);
  assert.equal(s.conflicts[0].kind, "rejected");
  assert.equal(s.conflicts[0].local.url, "???");
});

test("mergeUpdate never guesses when the base value is unknown", () => {
  const op = upd("a", { label: "mine" }, "T0", {}) as any;
  const m = mergeUpdate(op, item({ label: "theirs" }));
  assert.deepEqual(m.conflicting, ["label"]);
});

test("addConflict keeps a single open conflict per entry and merges local fields", () => {
  const base: SyncConflict = { id: "1", kind: "edit", itemId: "a", label: "A", local: { password: "p" }, fields: ["password"], server: null, createdAt: 1 };
  const next = addConflict([base], { ...base, id: "2", local: { notes: "n" }, fields: ["notes"], createdAt: 2 });
  assert.equal(next.length, 1);
  assert.deepEqual(next[0].local, { password: "p", notes: "n" });
  assert.deepEqual(next[0].fields.sort(), ["notes", "password"]);
});

/* ---------- overlay / status / mutex ---------- */

test("a server refresh does not hide pending offline changes", () => {
  const server = [item({ id: "a", label: "Old" })];
  const placeholder = item({ id: "offline_t1", label: "New offline" });
  const q: SyncOp[] = [
    { id: "c", kind: "create", tempId: "offline_t1", body: {}, queuedAt: 1 },
    upd("a", { label: "Edited" }, "T0"),
  ];
  const out = applyQueueToItems(server, q, [placeholder], "2026-01-02T00:00:00.000Z");
  assert.equal(out.length, 2);
  assert.equal(out.find((i) => i.id === "a")!.label, "Edited");
  assert.ok(out.some((i) => i.id === "offline_t1"));
});

test("sync status priority: revoked > conflict > offline > syncing > retrying > pending > synced", () => {
  const base = { offline: false, syncing: false, queue: [] as SyncOp[], conflicts: [] as SyncConflict[], sessionEnded: false, lastError: null, lastSyncedAt: 1000, now: 61_000 };
  assert.equal(deriveSyncStatus(base).state, "synced");
  assert.match(deriveSyncStatus(base).detail, /1 min ago/);
  assert.equal(deriveSyncStatus({ ...base, queue: [upd("a", {}, null)] }).state, "pending");
  assert.equal(deriveSyncStatus({ ...base, queue: [{ ...upd("a", {}, null), attempts: 2 }] }).state, "retrying");
  assert.equal(deriveSyncStatus({ ...base, syncing: true }).state, "syncing");
  assert.equal(deriveSyncStatus({ ...base, offline: true, syncing: true }).state, "offline");
  const cf = [{ id: "1" } as SyncConflict];
  assert.equal(deriveSyncStatus({ ...base, offline: true, conflicts: cf }).state, "conflict");
  assert.equal(deriveSyncStatus({ ...base, conflicts: cf, sessionEnded: true }).state, "revoked");
});

test("the mutex serialises queue mutations", async () => {
  const run = createMutex();
  const log: string[] = [];
  await Promise.all([
    run(async () => { log.push("a1"); await new Promise((r) => setTimeout(r, 10)); log.push("a2"); }),
    run(async () => { log.push("b1"); log.push("b2"); }),
  ]);
  assert.deepEqual(log, ["a1", "a2", "b1", "b2"]);
});

/* ---------- server-side helpers ---------- */

test("server: base version comparison", () => {
  const d = new Date("2026-03-04T05:06:07.123Z");
  assert.equal(checkBaseVersion(d, undefined).kind, "none");
  assert.equal(checkBaseVersion(d, "").kind, "none");
  assert.equal(checkBaseVersion(d, "not a date").kind, "invalid");
  assert.equal(checkBaseVersion(d, "2026-03-04T05:06:07.123Z").kind, "fresh");
  assert.equal(checkBaseVersion(d, "2026-03-04T05:06:07.124Z").kind, "stale");
  assert.equal(checkBaseVersion(undefined, "2026-03-04T05:06:07.124Z").kind, "fresh", "legacy docs are not blocked");
});

test("server: client request ids are validated", () => {
  assert.ok(isValidClientRequestId("c_offline_abc12345"));
  assert.ok(!isValidClientRequestId("short"));
  assert.ok(!isValidClientRequestId("has space in it!"));
  assert.ok(!isValidClientRequestId("x".repeat(65)));
  assert.match(clientRequestIdForTemp("offline_1700000000000_ab3de"), CLIENT_REQUEST_ID_PATTERN);
});

/* ---------- edits saved while a sync run is in flight ---------- */

test("an edit saved while the same entry is being sent is kept, not merged into the in-flight op and lost", async () => {
  const { s, store } = memStore([upd("a", { label: "first" }, "T0", { label: "Example" })]);
  let inFlightId: string | null = null;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const api: SyncApi = {
    async createItem() { return {}; },
    async updateItem(id) { await gate; return { item: item({ id, label: "first", updatedAt: "T1" }) }; },
    async toggleCode() { return {}; }, async deleteItem() { return {}; },
  };
  const run = runQueue(deps(api, store, { onInFlight: (id: string | null) => { inFlightId = id; } }));
  await new Promise((r) => setTimeout(r, 5)); // the run is now waiting on the network
  assert.ok(inFlightId, "engine reports the op being sent");
  // The user saves another edit of the same entry right now.
  await store.mutateQueue((q) => enqueueOp(q, upd("a", { notes: "late" }, "T0", { notes: "" }), new Set([inFlightId!])));
  release();
  await run;
  assert.equal(s.ops.length, 1, "the in-flight op is gone, the late edit is still queued");
  assert.deepEqual((s.ops[0] as any).body, { notes: "late" });
  assert.equal((s.ops[0] as any).baseUpdatedAt, "T1", "and it was rebased onto the version this device just wrote");
});

test("deleting an offline-created entry whose create is in flight does not cancel the create", () => {
  const create: SyncOp = { id: "c1", kind: "create", tempId: "offline_t5", body: { label: "N" }, queuedAt: 1 };
  const q = enqueueOp([create], { id: "d1", kind: "delete", itemId: "offline_t5", queuedAt: 2 }, new Set(["c1"]));
  assert.deepEqual(q.map((o) => o.kind), ["create", "delete"], "the delete follows the create to the server");
});
