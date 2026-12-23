import test from "node:test";
import assert from "node:assert/strict";
import { DesktopController, ControllerError, type ControllerEvent } from "../desktop/src/core/controller";
import { VaultApiClient, ApiError } from "../desktop/src/core/api-client";
import { SessionStore, type SecretBox } from "../desktop/src/core/session-store";
import { VaultStore } from "../desktop/src/core/vault-store";
import { ClipboardGuard } from "../desktop/src/core/clipboard-guard";
import { AutoLockTimer } from "../desktop/src/core/autolock";
import { StepUpGate } from "../desktop/src/core/stepup";
import { DEFAULT_CONFIG, mergeConfig } from "../desktop/src/core/config";
import type { DesktopConfig } from "../desktop/src/core/types";

const BASE = "https://v.example";
const PIN = "123456";

const item = (o: Record<string, any> = {}): any => ({
  id: "507f1f77bcf86cd799439011", entryType: "login", domainKey: "github.com", appName: "GitHub", label: "GitHub", url: "https://github.com", authType: "password",
  oauthProvider: null, category: "dev", hasPasskey: false, email: "me@x.com", username: "me", password: "PW-SECRET-1", totpSecret: null, securityCodes: [],
  customFields: [], cardDetails: null, tags: [], folderId: null, passwordHistory: [], notes: "NOTE-SECRET", favorite: false, decryptionStatus: "ok",
  updatedAt: "2026-01-01T00:00:00.000Z", ...o,
});

function makeServer() {
  const s: any = {
    items: [item()], sessionValid: true, hasPin: true, down: false, pinLockCalls: 0, logoutCalls: 0, reauthCalls: 0, calls: [] as string[],
    patchBodies: [] as any[], createBodies: [] as any[], serverUpdatedAt: null as string | null, release: null as any,
    devices: [
      { id: "sid-current", current: true, status: "active", client: "desktop", platform: "windows", deviceType: "desktop", deviceName: "PC", browser: null, appVersion: "1", ipHint: null, createdAt: "", createdApproximate: false, lastActiveAt: "", expiresAt: "", revokedAt: null, revokedReason: null },
      { id: "sid-other", current: false, status: "active", client: "web", platform: "linux", deviceType: "desktop", deviceName: "Chrome", browser: "Chrome", appVersion: null, ipHint: null, createdAt: "", createdApproximate: false, lastActiveAt: "", expiresAt: "", revokedAt: null, revokedReason: null },
    ],
  };
  const json = (status: number, body: any) => ({ status, ok: status >= 200 && status < 300, json: async () => (body === undefined ? body : JSON.parse(JSON.stringify(body))), text: async () => (typeof body === "string" ? body : JSON.stringify(body)) }) as any;
  const impl = (async (url: string, init: any) => {
    const u = new URL(url); const path = u.pathname; const m = init?.method || "GET"; const h = init?.headers || {};
    s.calls.push(`${m} ${path}`);
    if (s.down) throw new Error("ECONNREFUSED");
    if (path === "/api/desktop/latest") return json(200, { release: s.release });
    if (!s.sessionValid || h.Authorization !== "Bearer SESSION-TOKEN") return json(401, { error: "Unauthorized" });
    const body = init?.body ? JSON.parse(init.body) : {};
    if (path === "/api/me") return json(200, { authenticated: true, user: { userId: "u1", name: "Ann", email: "ann@x.com", username: null, image: null, sseRole: "member", sessionId: "sid-current" }, pinStatus: { hasPin: s.hasPin, unlocked: false, autoLockMinutes: 15, failedAttempts: 0, lockedUntil: null } });
    if (path === "/api/vault/pin") {
      if (body.action === "lock") { s.pinLockCalls++; return json(200, { ok: true }); }
      if (body.pin !== PIN) return json(401, { error: "Wrong PIN." });
      return json(200, { ok: true, pinToken: "PIN-TOKEN", pinStatus: { hasPin: true, unlocked: true, autoLockMinutes: 15, failedAttempts: 0, lockedUntil: null } });
    }
    if (path === "/api/auth/logout") { s.logoutCalls++; s.sessionValid = false; return json(200, { ok: true }); }
    if (path === "/api/vault/reauth") { s.reauthCalls++; return body.pin === PIN ? json(200, { reauthToken: "REAUTH", expiresInSec: 300 }) : json(401, { error: "Wrong PIN." }); }
    if (h["x-vault-pin-token"] !== "PIN-TOKEN") return json(423, { error: "Vault is locked." });
    if (path === "/api/vault" && m === "GET") return json(200, { items: s.items });
    if (path === "/api/vault" && m === "POST") { s.createBodies.push(body); const it = item({ id: "507f1f77bcf86cd799439022", label: body.label || "x", password: body.password }); s.items.push(it); return json(200, { ok: true, item: it }); }
    if (path.startsWith("/api/vault/devices")) {
      if (path.endsWith("revoke-others")) return json(200, { ok: true, revokedCount: 1 });
      if (m === "DELETE") return json(200, { ok: true });
      return json(200, { sessions: s.devices, currentSessionId: "sid-current" });
    }
    if (path === "/api/vault/export") return json(200, m === "POST" ? "ENCRYPTED-BACKUP" : "PLAIN-EXPORT");
    const mm = /^\/api\/vault\/([^/]+)$/.exec(path);
    if (mm && m === "PATCH") {
      s.patchBodies.push(body);
      const cur = s.items.find((i: any) => i.id === mm[1]);
      if (body.baseUpdatedAt && body.baseUpdatedAt !== cur.updatedAt) return json(409, { code: "SYNC_CONFLICT", error: "changed", item: cur });
      Object.assign(cur, body, { updatedAt: "2026-02-01T00:00:00.000Z" }); delete cur.baseUpdatedAt;
      return json(200, { ok: true, item: cur });
    }
    if (mm && m === "DELETE") { s.items = s.items.filter((i: any) => i.id !== mm[1]); return json(200, { ok: true }); }
    if (path === "/api/vault/bulk") return json(200, { ok: true, updatedCount: 1 });
    return json(404, { error: "nope" });
  }) as unknown as typeof fetch;
  return { s, impl };
}

function makeHarness(opts: { stored?: boolean; persistent?: boolean } = {}) {
  const { s, impl } = makeServer();
  // fake clock + timers
  let t = 1_000_000; let nid = 1; const q = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    now: () => t, setTimeout: (fn: () => void, ms: number) => { const id = nid++; q.set(id, { at: t + ms, fn }); return id; }, clearTimeout: (h: any) => { q.delete(h); },
    advance(ms: number) { const end = t + ms; for (;;) { const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; q.delete(due[0]); t = due[1].at; due[1].fn(); } t = end; },
  };
  const box: SecretBox = { isAvailable: () => opts.persistent !== false, backend: () => null, encrypt: (x) => Uint8Array.from(Buffer.from(x).map((b) => b ^ 7)), decrypt: (d) => Buffer.from(Array.from(d).map((b) => b ^ 7)).toString() };
  const file = { data: null as Uint8Array | null };
  const sessions = new SessionStore(box, { read: () => file.data, write: (d) => { file.data = d; }, remove: () => { file.data = null; } });
  if (opts.stored) sessions.save("SESSION-TOKEN", BASE);
  const clip = { text: "" };
  const clipboard = new ClipboardGuard({ readText: () => clip.text, writeText: (x) => { clip.text = x; }, clear: () => { clip.text = ""; } }, timers);
  const vault = new VaultStore();
  const stepUp = new StepUpGate(timers.now);
  const api = new VaultApiClient({ baseUrl: BASE, appVersion: "1.0.0", fetchImpl: impl });
  let config: DesktopConfig = { ...DEFAULT_CONFIG };
  const events: ControllerEvent[] = [];
  const opened: string[] = [];
  let ctrl!: DesktopController;
  const autolock = new AutoLockTimer(timers, () => ctrl.lock("inactivity"));
  let loopbackToken: string | Error = "SESSION-TOKEN";
  ctrl = new DesktopController({
    api, sessions, vault, clipboard, autolock, stepUp,
    getConfig: () => config, saveConfig: (c) => { config = c; },
    openExternal: async (u) => { opened.push(u); },
    startLoopback: async () => ({ port: 54321, result: loopbackToken instanceof Error ? Promise.reject(loopbackToken) : Promise.resolve(loopbackToken), cancel() {} }),
    host: { hostname: "Ann-PC", nodePlatform: "win32", arch: "x64", appVersion: "1.0.0" },
    fetchImpl: impl, emit: (e) => events.push(e), newRequestId: () => "req_" + Math.random().toString(36).slice(2, 12), now: timers.now,
  });
  const unlock = async () => { await ctrl.init(); if (ctrl.currentPhase === "signed-out") await ctrl.signIn(); await ctrl.unlock(PIN); };
  return { s, ctrl, api, vault, clip, file, events, opened, timers, sessions, unlock, setConfig: (c: Partial<DesktopConfig>) => { config = mergeConfig(config, c); }, getConfig: () => config, setLoopback: (v: string | Error) => { loopbackToken = v; }, stepUp };
}

const code = (e: unknown) => (e instanceof ControllerError ? e.code : e instanceof ApiError ? `api:${e.status}` : "other");
const expectCode = async (p: Promise<unknown> | (() => unknown), c: string) => {
  try { await (typeof p === "function" ? p() : p); } catch (e) { assert.equal(code(e), c); return; }
  assert.fail(`expected ${c}`);
};

/* ---------------- sign-in ---------------- */

test("no saved session: starts signed out", async () => {
  const h = makeHarness(); await h.ctrl.init();
  assert.equal(h.ctrl.state().phase, "signed-out");
});

test("sign-in opens the system browser at the vault server, registers a desktop login, and lands LOCKED (not unlocked)", async () => {
  const h = makeHarness(); await h.ctrl.init(); await h.ctrl.signIn();
  assert.equal(h.opened.length, 1);
  const u = new URL(h.opened[0]);
  assert.equal(u.origin, BASE); assert.equal(u.searchParams.get("desktop"), "1");
  assert.equal(u.searchParams.get("platform"), "windows");
  assert.match(u.searchParams.get("device_name")!, /Ann-PC \(Windows\)/);
  assert.equal(h.ctrl.state().phase, "locked");
  assert.equal(h.ctrl.state().user?.name, "Ann");
  assert.ok(h.file.data, "session saved with OS protection");
  await expectCode(() => h.ctrl.list(), "NOT_UNLOCKED");
});

test("sign-in failure or timeout leaves nothing behind", async () => {
  const h = makeHarness(); await h.ctrl.init(); h.setLoopback(new Error("Sign-in timed out. Please try again."));
  await expectCode(h.ctrl.signIn(), "SIGN_IN_FAILED");
  assert.equal(h.ctrl.state().phase, "signed-out"); assert.equal(h.api.hasSession(), false); assert.equal(h.file.data, null);
});

test("without OS secret storage the session stays in memory only", async () => {
  const h = makeHarness({ persistent: false }); await h.ctrl.init(); await h.ctrl.signIn();
  assert.equal(h.file.data, null); assert.equal(h.ctrl.state().phase, "locked"); assert.equal(h.ctrl.state().sessionPersisted, false);
});

/* ---------------- restore at launch ---------------- */

test("a saved session restores to LOCKED, never straight to unlocked", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init();
  assert.equal(h.ctrl.state().phase, "locked");
  await expectCode(() => h.ctrl.list(), "NOT_UNLOCKED");
});

test("a saved session the server has revoked is deleted", async () => {
  const h = makeHarness({ stored: true }); h.s.sessionValid = false; await h.ctrl.init();
  assert.equal(h.ctrl.state().phase, "signed-out"); assert.equal(h.file.data, null);
});

test("server unreachable at launch: stay locked with the session kept, offline flag set", async () => {
  const h = makeHarness({ stored: true }); h.s.down = true; await h.ctrl.init();
  assert.equal(h.ctrl.state().phase, "locked"); assert.equal(h.ctrl.state().offline, true); assert.ok(h.file.data);
});

/* ---------------- unlock / lock ---------------- */

test("wrong PIN keeps the vault locked; correct PIN loads the vault", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init();
  await expectCode(h.ctrl.unlock("000000"), "api:401");
  assert.equal(h.ctrl.state().phase, "locked");
  await expectCode(h.ctrl.unlock("12ab"), "other");
  await h.ctrl.unlock(PIN);
  assert.equal(h.ctrl.state().phase, "unlocked");
  assert.equal(h.ctrl.list().length, 1);
});

test("an account without a vault PIN is told to create one elsewhere", async () => {
  const h = makeHarness({ stored: true }); h.s.hasPin = false; await h.ctrl.init();
  assert.equal(h.ctrl.state().needsPinSetup, true);
  await expectCode(h.ctrl.unlock(PIN), "NO_PIN");
});

test("lock wipes the vault, the PIN token, step-up state and OUR clipboard content, and tells the server", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.ctrl.copy("507f1f77bcf86cd799439011", "password");
  assert.equal(h.clip.text, "PW-SECRET-1");
  await h.ctrl.stepUp(PIN); assert.equal(h.ctrl.stepUpFresh(), true);
  h.ctrl.lock("manual");
  assert.equal(h.ctrl.state().phase, "locked");
  assert.equal(h.vault.size, 0);
  assert.equal(h.api.hasPinToken(), false);
  assert.equal(h.clip.text, "");
  assert.equal(h.ctrl.stepUpFresh(), false);
  assert.equal(h.s.pinLockCalls, 1);
  assert.ok(h.file.data, "the session itself stays, so only the PIN is needed to unlock again");
  assert.ok(h.events.some((e) => e.type === "locked"));
  await expectCode(() => h.ctrl.reveal("507f1f77bcf86cd799439011", "password"), "NOT_UNLOCKED");
});

test("lock leaves a clipboard that now holds something else alone", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.ctrl.copy("507f1f77bcf86cd799439011", "password"); h.clip.text = "user's own text";
  h.ctrl.lock(); assert.equal(h.clip.text, "user's own text");
});

test("inactivity locks after the configured time; activity postpones it; the server's shorter window wins", async () => {
  const h = makeHarness({ stored: true }); h.setConfig({ autoLockMinutes: 5 }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.timers.advance(4 * 60_000); h.ctrl.noteActivity(); h.timers.advance(4 * 60_000);
  assert.equal(h.ctrl.state().phase, "unlocked");
  h.timers.advance(2 * 60_000);
  assert.equal(h.ctrl.state().phase, "locked");
  const h2 = makeHarness({ stored: true }); h2.setConfig({ autoLockMinutes: 60 }); await h2.ctrl.init(); await h2.ctrl.unlock(PIN);
  h2.timers.advance(16 * 60_000);
  assert.equal(h2.ctrl.state().phase, "locked", "server pin window is 15 min");
});

test("lock on sleep / minimize follow the settings", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.ctrl.onMinimize(); assert.equal(h.ctrl.state().phase, "unlocked", "lockOnMinimize is off by default");
  h.setConfig({ lockOnMinimize: true }); h.ctrl.onMinimize(); assert.equal(h.ctrl.state().phase, "locked");
  await h.ctrl.unlock(PIN); h.ctrl.onSystemSleepOrLock(); assert.equal(h.ctrl.state().phase, "locked");
});

/* ---------------- session end / sign-out ---------------- */

test("401 from the server (session revoked elsewhere) wipes everything and returns to sign-in", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.s.sessionValid = false;
  await assert.rejects(h.ctrl.refresh());
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.ctrl.state().phase, "signed-out");
  assert.equal(h.file.data, null); assert.equal(h.vault.size, 0); assert.equal(h.api.hasSession(), false);
  assert.ok(h.events.some((e) => e.type === "session-ended"));
});

test("423 from the server locks the app", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.api.setPinToken("EXPIRED");
  await assert.rejects(h.ctrl.refresh());
  assert.equal(h.ctrl.state().phase, "locked");
});

test("sign-out revokes the session on the server, then forgets it locally", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  h.ctrl.copy("507f1f77bcf86cd799439011", "password");
  await h.ctrl.signOut();
  assert.equal(h.s.logoutCalls, 1);
  assert.equal(h.ctrl.state().phase, "signed-out"); assert.equal(h.file.data, null); assert.equal(h.clip.text, ""); assert.equal(h.vault.size, 0);
  assert.equal(h.s.sessionValid, false);
});

/* ---------------- secrets and the renderer ---------------- */

test("nothing the renderer receives (state, events, list, detail) contains a password, note or token", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  const seen = JSON.stringify([h.ctrl.state(), h.events, h.ctrl.list(), h.ctrl.get("507f1f77bcf86cd799439011")]);
  for (const secret of ["PW-SECRET-1", "NOTE-SECRET", "SESSION-TOKEN", "PIN-TOKEN"]) assert.ok(!seen.includes(secret), secret);
});

test("copy puts the secret on the clipboard and clears it after the configured time", async () => {
  const h = makeHarness({ stored: true }); h.setConfig({ clipboardClearSeconds: 20 }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  const r = h.ctrl.copy("507f1f77bcf86cd799439011", "password");
  assert.equal(r.seconds, 20); assert.equal(h.clip.text, "PW-SECRET-1");
  h.timers.advance(21_000); assert.equal(h.clip.text, "");
  await expectCode(() => h.ctrl.copy("507f1f77bcf86cd799439011", "totp"), "NOT_FOUND");
  await expectCode(() => h.ctrl.copy("../../x", "password"), "other");
});

test("opening an entry's website only ever uses http(s) URLs", async () => {
  const h = makeHarness({ stored: true }); h.s.items = [item({ url: "javascript:alert(1)" }), item({ id: "507f1f77bcf86cd799439033", url: "github.com" })];
  await h.ctrl.init(); await h.ctrl.unlock(PIN);
  await expectCode(h.ctrl.openEntryUrl("507f1f77bcf86cd799439011"), "BAD_REQUEST");
  await h.ctrl.openEntryUrl("507f1f77bcf86cd799439033");
  assert.deepEqual(h.opened, ["https://github.com/"]);
});

/* ---------------- writing ---------------- */

test("create validates before any network call and sends an idempotency token", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  const before = h.s.calls.length;
  await expectCode(h.ctrl.create({ label: "x", walletDetails: { cardNumber: "4111" } }), "other");
  assert.equal(h.s.calls.length, before, "invalid input never reaches the server");
  const created = await h.ctrl.create({ label: "New", username: "u", password: "pw" });
  assert.equal(created.label, "New");
  assert.match(h.s.createBodies[0].clientRequestId, /^req_/);
  assert.equal(h.ctrl.list().length, 2);
});

test("update carries the version it was based on, and a conflict is reported without overwriting", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  await h.ctrl.update("507f1f77bcf86cd799439011", { label: "Renamed" });
  assert.equal(h.s.patchBodies[0].baseUpdatedAt, "2026-01-01T00:00:00.000Z");
  // another device changes the entry behind our back
  h.s.items[0].updatedAt = "2026-03-01T00:00:00.000Z"; h.s.items[0].label = "From phone";
  await expectCode(h.ctrl.update("507f1f77bcf86cd799439011", { label: "Mine" }), "CONFLICT");
  assert.equal(h.ctrl.get("507f1f77bcf86cd799439011").label, "From phone", "the newer server version is now shown");
  assert.equal(h.s.items[0].label, "From phone", "nothing was overwritten");
});

test("trash removes the entry locally and on the server", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  await h.ctrl.trash("507f1f77bcf86cd799439011");
  assert.equal(h.ctrl.list().length, 0); assert.equal(h.s.items.length, 0);
});

/* ---------------- step-up ---------------- */

test("export needs a recent PIN confirmation; the window expires", async () => {
  const h = makeHarness({ stored: true }); h.setConfig({ autoLockMinutes: 14 }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  await expectCode(h.ctrl.exportVault("json"), "STEP_UP_REQUIRED");
  await expectCode(h.ctrl.stepUp("000000"), "api:401");
  await expectCode(h.ctrl.exportVault("json"), "STEP_UP_REQUIRED");
  await h.ctrl.stepUp(PIN);
  assert.equal(await h.ctrl.exportVault("json"), "PLAIN-EXPORT");
  assert.equal(await h.ctrl.exportVault("encrypted", "a-long-passphrase!"), "ENCRYPTED-BACKUP");
  await expectCode(h.ctrl.exportVault("encrypted", "short"), "BAD_REQUEST");
  h.timers.advance(6 * 60_000);
  await expectCode(h.ctrl.exportVault("csv"), "STEP_UP_REQUIRED");
});

test("revoking devices needs step-up; revoking THIS device signs out", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  const other = "sid-other";
  await expectCode(h.ctrl.revokeDevice(other), "STEP_UP_REQUIRED");
  await expectCode(h.ctrl.revokeOtherDevices(), "STEP_UP_REQUIRED");
  await h.ctrl.stepUp(PIN);
  assert.deepEqual(await h.ctrl.revokeDevice(other), { signedOut: false });
  assert.equal(await h.ctrl.revokeOtherDevices(), 1);
  assert.deepEqual(await h.ctrl.revokeDevice("sid-current"), { signedOut: true });
  assert.equal(h.ctrl.state().phase, "signed-out");
});

test("weakening a security setting needs an unlocked vault and a fresh PIN; strengthening or cosmetic changes do not", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init();
  assert.equal(h.ctrl.updateConfig({ theme: "dark" }).theme, "dark", "cosmetic, allowed while locked");
  assert.equal(h.ctrl.updateConfig({ autoLockMinutes: 2 }).autoLockMinutes, 2, "stronger is always allowed");
  await expectCode(() => h.ctrl.updateConfig({ autoLockMinutes: 60 }), "NOT_UNLOCKED");
  await h.ctrl.unlock(PIN);
  await expectCode(() => h.ctrl.updateConfig({ autoLockMinutes: 60 }), "STEP_UP_REQUIRED");
  await h.ctrl.stepUp(PIN);
  assert.equal(h.ctrl.updateConfig({ autoLockMinutes: 60 }).autoLockMinutes, 60);
  assert.equal(h.getConfig().autoLockMinutes, 60);
  assert.equal(h.ctrl.updateConfig({ clipboardClearSeconds: 99999 }).clipboardClearSeconds, 300, "clamped");
});

/* ---------------- updates ---------------- */

test("update check announces a newer version once and opens only allowlisted URLs", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init();
  h.s.release = { available: true, version: "1.2.0", releaseUrl: "https://github.com/o/r/releases/tag/desktop-v1.2.0", changelog: "Fixes", assets: [{ platform: "win", arch: "x64", name: "Setup.exe", url: "https://github.com/o/r/releases/download/x/Setup.exe", sizeBytes: 9 }] };
  const info = await h.ctrl.checkForUpdates();
  assert.equal(info?.version, "1.2.0");
  await h.ctrl.checkForUpdates();
  assert.equal(h.events.filter((e) => e.type === "update").length, 1);
  await h.ctrl.openUpdate(true);
  assert.deepEqual(h.opened, ["https://github.com/o/r/releases/download/x/Setup.exe"]);
  h.setConfig({ checkUpdates: false });
  assert.equal(await h.ctrl.checkForUpdates(), null);
});

test("a wrong PIN on step-up is NOT treated as a dead session (the server answers 401 for it)", async () => {
  const h = makeHarness({ stored: true }); await h.ctrl.init(); await h.ctrl.unlock(PIN);
  await expectCode(h.ctrl.stepUp("000000"), "api:401");
  assert.equal(h.ctrl.state().phase, "unlocked");
  assert.equal(h.api.hasSession(), true);
  assert.ok(h.file.data);
});
