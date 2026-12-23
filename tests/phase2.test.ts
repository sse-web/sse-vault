import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeCollection } from "./helpers";
import { __setRateLimitCollectionForTests, checkRateLimit } from "../src/lib/rate-limit";
import {
  DEFAULT_PREFS,
  EMAIL_SENT_ELSEWHERE,
  __setNotificationDepsForTests,
  listNotifications,
  notify,
  prefsUpdateSchema,
  resolvePrefs,
} from "../src/lib/notifications";
import { REAUTH_TTL_MS, mintReauthToken, verifyReauthToken } from "../src/lib/reauth";
import { breachSetKey, checkPasswords, fingerprintOf, parseRange, sha1Upper, type CachedResult } from "../src/lib/breach";
import { passkeyPublicId, readSignCount, signCountRegressed, toPasskeyDTO } from "../src/lib/webauthn";

/* ------------------------------ rate limiting ----------------------------- */
test("rate limiter allows up to the limit then blocks, per subject and window", async () => {
  __setRateLimitCollectionForTests(fakeCollection());
  const rule = { scope: "t", limit: 3, windowMs: 60_000 };
  const t = 1_000_000;
  const r = [];
  for (let i = 0; i < 4; i++) r.push(await checkRateLimit(rule, "alice", t));
  assert.deepEqual(r.map((x) => x.allowed), [true, true, true, false]);
  assert.ok(r[3].retryAfterSec >= 1 && r[3].retryAfterSec <= 60);
  assert.equal((await checkRateLimit(rule, "bob", t)).allowed, true, "other users are unaffected");
  assert.equal((await checkRateLimit(rule, "alice", t + 61_000)).allowed, true, "new window resets");
});

/* ------------------------------ reauth tokens ----------------------------- */
test("reauth token is bound to user + session and expires", () => {
  const now = 5_000_000;
  const { token } = mintReauthToken({ userId: "u1", sessionId: "s1" }, now);
  assert.equal(verifyReauthToken(token, { userId: "u1", sessionId: "s1" }, now + 1000), true);
  assert.equal(verifyReauthToken(token, { userId: "u2", sessionId: "s1" }, now + 1000), false);
  assert.equal(verifyReauthToken(token, { userId: "u1", sessionId: "s2" }, now + 1000), false);
  assert.equal(verifyReauthToken(token, { userId: "u1", sessionId: "s1" }, now + REAUTH_TTL_MS + 1), false);
  const [p, sig] = token.split(".");
  assert.equal(verifyReauthToken(`${p}.${sig.slice(0, -2)}xx`, { userId: "u1", sessionId: "s1" }, now), false);
  assert.equal(verifyReauthToken(null, { userId: "u1", sessionId: "s1" }), false);
  assert.equal(verifyReauthToken("garbage", { userId: "u1", sessionId: "s1" }), false);
});

/* ------------------------------ notifications ----------------------------- */
let col: ReturnType<typeof fakeCollection>;
let sent: Array<{ to: string; subject: string; message: string }>;
beforeEach(() => {
  col = fakeCollection();
  sent = [];
  __setNotificationDepsForTests({
    col,
    emailSender: async (p) => {
      sent.push(p);
      return true;
    },
  });
});

const base = { userId: "u1", email: "a@b.co", name: "A", emailMasterEnabled: true, storedPrefs: null as unknown };

test("notify stores an in-app notification and emails when enabled", async () => {
  const r = await notify({ ...base, type: "new_device_signin", dedupeKey: "k1", title: "New device", body: "Signed in on Chrome on Windows" });
  assert.deepEqual(r, { status: "sent", inApp: true, email: "sent" });
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].message.includes("password"), "no vault contents");
  const list = await listNotifications("u1");
  assert.equal(list.notifications.length, 1);
  assert.equal(list.unreadCount, 1);
});

test("duplicates are dropped (no second notification or email)", async () => {
  await notify({ ...base, type: "new_device_signin", dedupeKey: "same", title: "t", body: "b" });
  const again = await notify({ ...base, type: "new_device_signin", dedupeKey: "same", title: "t", body: "b" });
  assert.deepEqual(again, { status: "duplicate" });
  assert.equal(sent.length, 1);
  assert.equal(col.docs.length, 1);
});

test("preferences are honoured per channel", async () => {
  const prefs = { events: { new_device_signin: { inApp: false, email: false } } };
  assert.deepEqual(await notify({ ...base, storedPrefs: prefs, type: "new_device_signin", dedupeKey: "a", title: "t", body: "b" }), { status: "disabled" });
  const emailOff = { events: { passkey_added: { inApp: true, email: false } } };
  const r = await notify({ ...base, storedPrefs: emailOff, type: "passkey_added", dedupeKey: "b", title: "t", body: "b" });
  assert.deepEqual(r, { status: "sent", inApp: true, email: "skipped" });
  assert.equal(sent.length, 0);
});

test("master email switch off suppresses email but keeps in-app", async () => {
  const r = await notify({ ...base, emailMasterEnabled: false, type: "passkey_removed", dedupeKey: "m", title: "t", body: "b" });
  assert.deepEqual(r, { status: "sent", inApp: true, email: "skipped" });
});

test("events whose email already exists elsewhere never send a second email", async () => {
  for (const t of EMAIL_SENT_ELSEWHERE) {
    const r = await notify({ ...base, storedPrefs: { events: { [t]: { inApp: true, email: true } } }, type: t, dedupeKey: `x-${t}`, title: "t", body: "b" });
    assert.equal((r as { email: string }).email, "skipped");
  }
  assert.equal(sent.length, 0);
});

test("in-app disabled still de-duplicates but is hidden from the list", async () => {
  await notify({ ...base, storedPrefs: { events: { passkey_added: { inApp: false, email: true } } }, type: "passkey_added", dedupeKey: "h", title: "t", body: "b" });
  assert.equal((await listNotifications("u1")).notifications.length, 0);
  assert.equal(sent.length, 1);
});

test("a user only ever sees their own notifications", async () => {
  await notify({ ...base, type: "breach_found", dedupeKey: "1", title: "mine", body: "b" });
  await notify({ ...base, userId: "u2", type: "breach_found", dedupeKey: "1", title: "theirs", body: "b" });
  const mine = await listNotifications("u1");
  assert.deepEqual(mine.notifications.map((n) => n.title), ["mine"]);
});

test("notify never throws when email or storage fails", async () => {
  __setNotificationDepsForTests({ col, emailSender: async () => { throw new Error("smtp down"); } });
  const r = await notify({ ...base, type: "new_device_signin", dedupeKey: "e", title: "t", body: "b" });
  assert.equal((r as { email: string }).email, "failed");
  __setNotificationDepsForTests({ col: { createIndex: async () => { throw new Error("db"); }, insertOne: async () => { throw new Error("db"); } } as any });
  assert.deepEqual(await notify({ ...base, type: "new_device_signin", dedupeKey: "z", title: "t", body: "b" }), { status: "error" });
});

test("preference validation rejects unknown events and extra keys", () => {
  assert.equal(prefsUpdateSchema.safeParse({ events: { new_device_signin: { inApp: true, email: false } } }).success, true);
  assert.equal(prefsUpdateSchema.safeParse({ events: { evil_event: { inApp: true, email: true } } }).success, false);
  assert.equal(prefsUpdateSchema.safeParse({ events: { passkey_added: { inApp: true, email: true, extra: 1 } } }).success, false);
  assert.equal(prefsUpdateSchema.safeParse({ events: { passkey_added: { inApp: "yes", email: true } } }).success, false);
  assert.deepEqual(resolvePrefs(undefined), resolvePrefs({ events: { nope: 1 } }));
  assert.equal(resolvePrefs(null).new_device_signin.inApp, DEFAULT_PREFS.new_device_signin.inApp);
});

/* ---------------------------------- breach -------------------------------- */
function hibpFor(passwordsBreached: Record<string, number>, calls: string[], fail: Set<string> = new Set()) {
  return async (prefix: string) => {
    calls.push(prefix);
    if (fail.has(prefix)) return null;
    const lines = ["0000000000000000000000000000000000A:0"];
    for (const [pw, n] of Object.entries(passwordsBreached)) {
      const h = sha1Upper(pw);
      if (h.startsWith(prefix)) lines.push(`${h.slice(5)}:${n}`);
    }
    return lines.join("\r\n");
  };
}
function memCache() {
  const rows = new Map<string, CachedResult>();
  return {
    rows,
    getCached: async (ids: string[]) => ids.flatMap((i) => (rows.has(i) ? [rows.get(i)!] : [])),
    putCached: async (r: CachedResult[]) => r.forEach((x) => rows.set(x.entryId, x)),
  };
}

test("k-anonymity: only 5-char prefixes are requested; breached entries found", async () => {
  const calls: string[] = [];
  const cache = memCache();
  const res = await checkPasswords(
    [{ id: "a", password: "password123" }, { id: "b", password: "Zk9$unique-never-leaked-77" }],
    { fetchRange: hibpFor({ password123: 9999 }, calls), ...cache }
  );
  assert.deepEqual(res.compromised, [{ id: "a", count: 9999 }]);
  assert.equal(res.checkedCount, 2);
  assert.ok(calls.every((c) => /^[0-9A-F]{5}$/.test(c)));
  const stored = JSON.stringify([...cache.rows.values()]);
  assert.ok(!stored.includes("password123") && !stored.includes(sha1Upper("password123")), "cache stores no password or raw SHA-1");
});

test("cache prevents repeat lookups until the password changes, ttl expires or force is set", async () => {
  const calls: string[] = [];
  const cache = memCache();
  const entries = [{ id: "a", password: "hunter2hunter2" }];
  const deps = { fetchRange: hibpFor({}, calls), ...cache, ttlMs: 1000, now: 10_000 };
  await checkPasswords(entries, deps);
  assert.equal(calls.length, 1);
  const hit = await checkPasswords(entries, { ...deps, now: 10_500 });
  assert.equal(calls.length, 1);
  assert.equal(hit.cacheHits, 1);
  await checkPasswords([{ id: "a", password: "changed-password-1" }], { ...deps, now: 10_600 });
  assert.equal(calls.length, 2, "changed password is re-checked");
  await checkPasswords(entries, { ...deps, now: 12_000 });
  assert.equal(calls.length, 3, "expired entry is re-checked");
  await checkPasswords(entries, { ...deps, now: 12_100, force: true });
  assert.equal(calls.length, 4, "force bypasses cache");
});

test("failed lookups are unchecked, never cached, never counted as safe", async () => {
  const calls: string[] = [];
  const cache = memCache();
  const pw = "network-down-password";
  const fail = new Set([sha1Upper(pw).slice(0, 5)]);
  const res = await checkPasswords([{ id: "a", password: pw }], { fetchRange: hibpFor({}, calls, fail), ...cache });
  assert.deepEqual(res.uncheckedIds, ["a"]);
  assert.equal(res.checkedCount, 0);
  assert.equal(cache.rows.size, 0);
});

test("cached breached results still report as compromised", async () => {
  const cache = memCache();
  const calls: string[] = [];
  const entries = [{ id: "a", password: "password123" }];
  const deps = { fetchRange: hibpFor({ password123: 5 }, calls), ...cache, now: 1, ttlMs: 1e9 };
  await checkPasswords(entries, deps);
  const again = await checkPasswords(entries, deps);
  assert.deepEqual(again.compromised, [{ id: "a", count: 5 }]);
  assert.equal(calls.length, 1);
});

test("breach helpers", () => {
  assert.equal(parseRange("ABC:3\r\nDEF:0\nxyz").size, 1);
  assert.equal(breachSetKey([{ id: "b" }, { id: "a" }]), breachSetKey([{ id: "a" }, { id: "b" }]));
  assert.notEqual(fingerprintOf("A".repeat(40), "s1"), fingerprintOf("A".repeat(40), "s2"));
});

/* --------------------------------- passkeys ------------------------------- */
test("passkey DTO hides key material and uses an opaque id", () => {
  const dto = toPasskeyDTO({ credentialId: "RAW-CRED-ID-123456", publicKeySpkiBase64: "SECRETKEYMATERIAL", algorithm: -7, label: "Laptop", createdAt: "2025-01-01T00:00:00Z" });
  const text = JSON.stringify(dto);
  assert.ok(!text.includes("SECRETKEYMATERIAL") && !text.includes("RAW-CRED-ID-123456"));
  assert.equal(dto.id, passkeyPublicId("RAW-CRED-ID-123456"));
  assert.match(dto.id, /^[0-9a-f]{24}$/);
  assert.equal(dto.algorithm, "ES256 (ECDSA P-256)");
  assert.equal(dto.useCount, 0);
});

test("signature counter regression detection", () => {
  assert.equal(signCountRegressed(0, 0), false, "non-counting authenticators");
  assert.equal(signCountRegressed(0, 1), false);
  assert.equal(signCountRegressed(5, 6), false);
  assert.equal(signCountRegressed(5, 5), true);
  assert.equal(signCountRegressed(5, 2), true);
  assert.equal(signCountRegressed(5, 0), true);
  const buf = Buffer.alloc(37);
  buf.writeUInt32BE(42, 33);
  assert.equal(readSignCount(buf.toString("base64url")), 42);
  assert.equal(readSignCount("AAAA"), null);
});
