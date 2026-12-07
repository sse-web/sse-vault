import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSecurity, type AuditItem } from "../src/lib/security-score";

const item = (id: string, over: Partial<AuditItem> = {}): AuditItem => ({
  id, entryType: "login", authType: "password", password: `Zx9!kQ2#mV7$pL4wR8-${id}`, totpSecret: "SECRET", hasPasskey: false,
  domainKey: `${id}.com`, appName: id, label: id, email: `${id}@x.co`, username: null, securityCodes: [], decryptionStatus: "ok", ...over,
});

const overview = {
  account: { hasPin: true, autoLockMinutes: 5, webAuthnCount: 1, hasSecurityQuestions: true, emailAlertsEnabled: true, emailAlertsConfigured: true },
  sessions: { activeCount: 1, otherActiveCount: 0, staleOtherCount: 0, lastSignInAt: null },
  backup: { lastEncryptedBackupAt: new Date().toISOString() },
};
const breachOk = { checkedAt: new Date().toISOString(), checkedCount: 3, compromised: [], uncheckedCount: 0, status: "complete" as const };

test("a healthy vault scores 100 / Excellent", () => {
  const a = analyzeSecurity({ items: [item("a"), item("b"), item("c")], overview, breach: breachOk });
  assert.equal(a.score, 100);
  assert.equal(a.grade, "Excellent");
  assert.equal(a.recommendations.length, 0);
  assert.equal(a.pending.length, 0);
});

test("unassessed factors are excluded, not counted as safe or unsafe", () => {
  const a = analyzeSecurity({ items: [item("a")], overview: null, breach: null });
  const unknown = a.factors.filter((f) => f.status === "unknown").map((f) => f.id);
  assert.ok(unknown.includes("breached") && unknown.includes("account") && unknown.includes("sessions") && unknown.includes("backup"));
  assert.ok(a.coveragePercent < 100);
  assert.deepEqual(a.pending.sort(), ["breach", "sessions"]);
  assert.ok(a.recommendations.some((r) => r.id === "run-breach"));
});

test("weak and reused passwords are detected and lower the score", () => {
  const a = analyzeSecurity({
    items: [item("a", { password: "123456" }), item("b", { password: "Same!Pass#2024xx" }), item("c", { password: "Same!Pass#2024xx" })],
    overview, breach: breachOk,
  });
  assert.equal(a.weakPasswords.length, 1);
  assert.equal(a.reusedGroups.length, 1);
  assert.equal(a.reusedCount, 2);
  assert.ok(a.score < 100);
  const ids = a.recommendations.map((r) => r.id);
  assert.ok(ids.includes("reused") && ids.includes("weak"));
});

test("missing 2FA vs passkey-only are distinguished", () => {
  const a = analyzeSecurity({
    items: [item("none", { totpSecret: null }), item("totp"), item("pk", { totpSecret: null, hasPasskey: true })],
    overview, breach: breachOk,
  });
  assert.deepEqual(a.missingTwoFactor.map((i) => i.id), ["none"]);
  assert.deepEqual(a.missingPasskeyOnly.map((i) => i.id), ["totp"]);
});

test("breach results are linked to entries and rank critical first", () => {
  const items = [item("a"), item("b", { password: "123456" })];
  const a = analyzeSecurity({ items, overview, breach: { ...breachOk, checkedCount: 2, compromised: [{ id: "a", count: 4242 }] } });
  assert.equal(a.breachedItems[0].item.id, "a");
  assert.equal(a.recommendations[0].id, "breached");
  assert.equal(a.recommendations[0].severity, "critical");
  assert.ok(a.recommendations[0].action?.href.startsWith("/vault/"));
});

test("stale backup and stale sessions produce actionable recommendations", () => {
  const a = analyzeSecurity({
    items: [item("a")],
    overview: { ...overview, backup: { lastEncryptedBackupAt: null }, sessions: { activeCount: 3, otherActiveCount: 2, staleOtherCount: 1, lastSignInAt: null } },
    breach: breachOk,
  });
  const ids = a.recommendations.map((r) => r.id);
  assert.ok(ids.includes("backup") && ids.includes("stale-sessions"));
  assert.equal(a.recommendations.find((r) => r.id === "stale-sessions")!.action!.href, "/vault/devices");
});

test("partial breach checks never read as safe", () => {
  const a = analyzeSecurity({ items: [item("a")], overview, breach: { ...breachOk, checkedCount: 0, uncheckedCount: 1, status: "partial" } });
  assert.equal(a.factors.find((f) => f.id === "breached")!.status, "unknown");
});

test("empty vault does not divide by zero", () => {
  const a = analyzeSecurity({ items: [], overview: null, breach: null });
  assert.equal(a.score, 100);
});
