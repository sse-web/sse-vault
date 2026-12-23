import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_MAX_AGE_MS,
  __setSessionCollectionsForTests,
  legacySidHash,
  listSessions,
  registerSession,
  revokeOtherSessions,
  revokeSession,
  summarizeSessions,
  validateSession,
} from "../src/lib/session-registry";
import { fakeCollection } from "./helpers";

let sessions: ReturnType<typeof fakeCollection>;
let state: ReturnType<typeof fakeCollection>;

beforeEach(() => {
  delete process.env.SESSION_LEGACY_TOKENS;
  delete process.env.SESSION_MAX_ACTIVE;
  process.env.SESSION_VALIDATION_CACHE_MS = "2000";
  sessions = fakeCollection();
  state = fakeCollection();
  __setSessionCollectionsForTests({ sessions, state });
});

const payloadFor = (userId: string, r: { sid?: string; expiresAt: number }) =>
  ({ user: { sub: userId }, accessToken: "x", expiresAt: r.expiresAt, sid: r.sid }) as any;

async function login(userId: string, ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 Safari/537.36", now?: number) {
  const r = await registerSession({ userId, native: false, hints: { userAgent: ua, ip: "203.0.113.77" }, now });
  return { r, payload: payloadFor(userId, r), token: "tok-" + r.sid };
}

test("register then validate returns the registry session", async () => {
  const { r, payload, token } = await login("u1");
  const v = await validateSession({ payload, rawToken: token });
  assert.ok(v);
  assert.equal(v!.legacy, false);
  const list = await listSessions("u1", v!.publicId);
  assert.equal(list.length, 1);
  assert.equal(list[0].current, true);
  assert.equal(list[0].deviceName, "Chrome on Windows");
  assert.equal(list[0].ipHint, "203.0.113.x");
  assert.ok(!JSON.stringify(list).includes(r.sid), "DTO must not contain the session secret");
});

test("stores only a hash of the sid", async () => {
  const { r } = await login("u1");
  assert.ok(!JSON.stringify(sessions.docs).includes(r.sid));
});

test("revoked session is rejected immediately (cache evicted)", async () => {
  const { payload, token } = await login("u1");
  const v = await validateSession({ payload, rawToken: token });
  assert.ok(v);
  assert.equal(await revokeSession("u1", v!.publicId, "user"), "revoked");
  assert.equal(await validateSession({ payload, rawToken: token }), null);
});

test("a user cannot revoke or see another user's session", async () => {
  const a = await login("alice");
  const va = await validateSession({ payload: a.payload, rawToken: a.token });
  assert.equal(await revokeSession("mallory", va!.publicId, "user"), "not_found");
  assert.ok(await validateSession({ payload: a.payload, rawToken: a.token }));
  assert.equal((await listSessions("mallory", null)).length, 0);
});

test("a token whose sid belongs to another user is rejected", async () => {
  const a = await login("alice");
  const forged = payloadFor("bob", a.r);
  assert.equal(await validateSession({ payload: forged, rawToken: "t" }), null);
});

test("unregistered sid is rejected", async () => {
  const p = payloadFor("u1", { sid: "A".repeat(32), expiresAt: Date.now() + 1e6 });
  assert.equal(await validateSession({ payload: p, rawToken: "t" }), null);
});

test("expired payload is rejected", async () => {
  const { r } = await login("u1");
  const p = payloadFor("u1", { sid: r.sid, expiresAt: Date.now() - 1 });
  assert.equal(await validateSession({ payload: p, rawToken: "t" }), null);
});

test("revoke-others keeps the current session and ends the rest", async () => {
  const cur = await login("u1");
  const other1 = await login("u1", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari");
  const other2 = await login("u1");
  const vc = await validateSession({ payload: cur.payload, rawToken: cur.token });
  const { revokedCount } = await revokeOtherSessions("u1", vc!.publicId);
  assert.equal(revokedCount, 2);
  assert.ok(await validateSession({ payload: cur.payload, rawToken: cur.token }));
  assert.equal(await validateSession({ payload: other1.payload, rawToken: other1.token }), null);
  assert.equal(await validateSession({ payload: other2.payload, rawToken: other2.token }), null);
});

test("revoke-others never touches another user's sessions", async () => {
  const a = await login("alice");
  const b = await login("bob");
  const va = await validateSession({ payload: a.payload, rawToken: a.token });
  await revokeOtherSessions("alice", va!.publicId);
  assert.ok(await validateSession({ payload: b.payload, rawToken: b.token }));
});

test("legacy token (no sid) is adopted, not signed out, and becomes revocable", async () => {
  const exp = Date.now() + SESSION_MAX_AGE_MS - 3600_000;
  const p = payloadFor("u1", { expiresAt: exp });
  const v = await validateSession({ payload: p, rawToken: "legacy-raw-token" });
  assert.ok(v && v.legacy);
  const list = await listSessions("u1", v!.publicId);
  assert.equal(list[0].createdApproximate, true);
  assert.equal(sessions.docs[0].sidHash, legacySidHash("legacy-raw-token"));
  await revokeSession("u1", v!.publicId, "user");
  assert.equal(await validateSession({ payload: p, rawToken: "legacy-raw-token" }), null);
});

test("revoke-others also kills legacy tokens that were never seen", async () => {
  const cur = await login("u1");
  const vc = await validateSession({ payload: cur.payload, rawToken: cur.token });
  // legacy token issued before the cutoff, never adopted
  const oldLegacy = payloadFor("u1", { expiresAt: Date.now() + SESSION_MAX_AGE_MS - 86_400_000 });
  await revokeOtherSessions("u1", vc!.publicId, Date.now());
  assert.equal(await validateSession({ payload: oldLegacy, rawToken: "unseen-legacy" }), null);
});

test("SESSION_LEGACY_TOKENS=reject disables adoption", async () => {
  process.env.SESSION_LEGACY_TOKENS = "reject";
  const p = payloadFor("u1", { expiresAt: Date.now() + 1e6 });
  assert.equal(await validateSession({ payload: p, rawToken: "legacy" }), null);
});

test("session limit revokes the oldest sessions", async () => {
  process.env.SESSION_MAX_ACTIVE = "3";
  const t0 = Date.now() - 10_000;
  const s1 = await login("u1", undefined, t0);
  await login("u1", undefined, t0 + 1000);
  await login("u1", undefined, t0 + 2000);
  await login("u1", undefined, t0 + 3000);
  const active = (await listSessions("u1", null)).filter((s) => s.status === "active");
  assert.equal(active.length, 3);
  assert.equal(await validateSession({ payload: s1.payload, rawToken: s1.token }), null);
});

test("summarizeSessions flags stale other sessions", async () => {
  const now = Date.now();
  const mk = (id: string, current: boolean, idleDays: number) => ({
    id, current, status: "active", createdAt: new Date(now - 1e9).toISOString(),
    lastActiveAt: new Date(now - idleDays * 86_400_000).toISOString(),
  }) as any;
  const sum = summarizeSessions([mk("a", true, 0), mk("b", false, 20), mk("c", false, 1)], 14, now);
  assert.deepEqual([sum.activeCount, sum.otherActiveCount, sum.staleOtherCount], [3, 2, 1]);
});
