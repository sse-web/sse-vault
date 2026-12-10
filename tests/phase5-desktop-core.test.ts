import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { DEFAULT_CONFIG, isWeakening, mergeConfig, sanitizeConfig } from "../desktop/src/core/config";
import { AutoLockTimer, type TimerApi } from "../desktop/src/core/autolock";
import { ClipboardGuard, type ClipboardLike, type GuardTimers } from "../desktop/src/core/clipboard-guard";
import { StepUpGate } from "../desktop/src/core/stepup";
import { SessionStore, persistenceStatus, type SecretBox } from "../desktop/src/core/session-store";
import {
  contentSecurityPolicy, deviceLabel, isAllowedApiBase, isAllowedNavigation, isSafeEntryUrl, isSafeExternalUrl, normalizeApiBase, normalizeEntryUrl,
} from "../desktop/src/core/security-policy";
import { ApiError, VaultApiClient } from "../desktop/src/core/api-client";
import { buildLoginUrl, newState, startLoopback } from "../desktop/src/core/oauth-loopback";
import { checkForUpdate, isNewerVersion, pickAsset, type ReleaseAsset } from "../desktop/src/core/update-check";
import { totpCode, base32Decode } from "../desktop/src/core/totp";
import { searchItems } from "../desktop/src/core/search";
import { VaultStore, toListItem } from "../desktop/src/core/vault-store";
import { ValidationError, parseCopyField, parseId, parseItemInput, parsePin } from "../desktop/src/core/validators";
import { buildDesktopRedirect, isValidDesktopState, parseDesktopRedirect } from "../src/lib/desktop-auth";
import { classifyDesktopAsset, mapDesktopRelease } from "../src/lib/desktop-release";
import { isDesktopTag } from "../src/lib/apk-release";

/* ---------------- fakes ---------------- */

function fakeTimers(): TimerApi & GuardTimers & { advance(ms: number): void; pending(): number } {
  let t = 1_000_000;
  let nextId = 1;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    setTimeout(fn, ms) { const id = nextId++; q.set(id, { at: t + ms, fn }); return id; },
    clearTimeout(h) { q.delete(h as number); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        q.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    },
    pending: () => q.size,
  };
}

const vi = (over: Record<string, any> = {}): any => ({
  id: "i1", entryType: "login", domainKey: "github.com", appName: "GitHub", label: "GitHub", url: "https://github.com", authType: "password",
  oauthProvider: null, category: "dev", hasPasskey: false, email: "me@x.com", username: "me", password: "s3cret-pw", totpSecret: null,
  securityCodes: [], customFields: [], cardDetails: null, tags: [], folderId: null, passwordHistory: [], notes: null, favorite: false,
  decryptionStatus: "ok", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
});

/* ---------------- config ---------------- */

test("config: invalid values fall back, numbers are clamped, unknown keys are dropped", () => {
  const c = sanitizeConfig({ theme: "neon", autoLockMinutes: 99999, clipboardClearSeconds: 0, lockOnSleep: "yes", evil: 1 });
  assert.equal(c.theme, "system");
  assert.equal(c.autoLockMinutes, 240);
  assert.equal(c.clipboardClearSeconds, 5, "there is no 'never clear'");
  assert.equal(c.lockOnSleep, true);
  assert.ok(!("evil" in c));
  assert.equal(sanitizeConfig({ autoLockMinutes: -4 }).autoLockMinutes, 1, "there is no 'never lock'");
  assert.deepEqual(sanitizeConfig(null), DEFAULT_CONFIG);
});

test("config: weakening detection", () => {
  const base = { ...DEFAULT_CONFIG };
  assert.equal(isWeakening(base, mergeConfig(base, { autoLockMinutes: 30 })), true);
  assert.equal(isWeakening(base, mergeConfig(base, { autoLockMinutes: 1 })), false);
  assert.equal(isWeakening(base, mergeConfig(base, { lockOnSleep: false })), true);
  assert.equal(isWeakening(base, mergeConfig(base, { theme: "dark" })), false);
  assert.equal(isWeakening(base, mergeConfig(base, { hideFromScreenCapture: false })), true);
});

/* ---------------- auto-lock ---------------- */

test("auto-lock fires after the idle period", () => {
  const t = fakeTimers(); let locked = 0;
  const a = new AutoLockTimer(t, () => locked++);
  a.start(5);
  t.advance(4 * 60_000 + 59_000);
  assert.equal(locked, 0);
  t.advance(2_000);
  assert.equal(locked, 1);
  assert.equal(a.isRunning, false);
});

test("auto-lock: activity postpones, and the remaining time is correct", () => {
  const t = fakeTimers(); let locked = 0;
  const a = new AutoLockTimer(t, () => locked++);
  a.start(1);
  t.advance(50_000); a.activity();
  t.advance(50_000);
  assert.equal(locked, 0, "activity at 50s pushed the deadline to 110s");
  assert.equal(a.remainingMs(), 10_000);
  t.advance(11_000);
  assert.equal(locked, 1);
});

test("auto-lock: setMinutes shortens without counting as activity; stop prevents locking", () => {
  const t = fakeTimers(); let locked = 0;
  const a = new AutoLockTimer(t, () => locked++);
  a.start(10);
  t.advance(3 * 60_000);
  a.setMinutes(2); // already idle for 3 min > 2 min: must lock right away
  t.advance(1);
  assert.equal(locked, 1);
  a.start(1); a.stop(); t.advance(120_000);
  assert.equal(locked, 1);
  assert.equal(t.pending(), 0);
});

/* ---------------- clipboard ---------------- */

function fakeClipboard() {
  const c = { text: "", clears: 0 } as { text: string; clears: number };
  const api: ClipboardLike = { readText: () => c.text, writeText: (x) => { c.text = x; }, clear: () => { c.text = ""; c.clears++; } };
  return { c, api };
}

test("clipboard: cleared after the timeout when it still holds our secret", () => {
  const t = fakeTimers(); const { c, api } = fakeClipboard();
  const g = new ClipboardGuard(api, t);
  g.copy("hunter2", 30);
  assert.equal(c.text, "hunter2");
  t.advance(29_000); assert.equal(c.text, "hunter2");
  t.advance(2_000); assert.equal(c.text, "");
});

test("clipboard: never clears something the user copied afterwards", () => {
  const t = fakeTimers(); const { c, api } = fakeClipboard();
  const g = new ClipboardGuard(api, t);
  g.copy("hunter2", 10);
  c.text = "my shopping list"; // user copies something else
  t.advance(11_000);
  assert.equal(c.text, "my shopping list");
  assert.equal(c.clears, 0);
});

test("clipboard: a newer copy replaces the older timer; clearNow wipes on lock", () => {
  const t = fakeTimers(); const { c, api } = fakeClipboard();
  const g = new ClipboardGuard(api, t);
  g.copy("first", 10);
  t.advance(8_000);
  g.copy("second", 10);
  t.advance(5_000); // the first timer would have fired by now
  assert.equal(c.text, "second");
  assert.equal(g.clearNow(), true);
  assert.equal(c.text, "");
  assert.equal(g.clearNow(), false, "nothing of ours left to clear");
});

test("clipboard guard keeps only a digest, never the secret", () => {
  const t = fakeTimers(); const { api } = fakeClipboard();
  const g = new ClipboardGuard(api, t);
  g.copy("super-secret-value-123", 10);
  assert.ok(!JSON.stringify(Object.entries(g as any)).includes("super-secret-value-123"));
});

/* ---------------- step-up ---------------- */

test("step-up: fresh within the window, stale after, token expires, reset clears", () => {
  let now = 0; const s = new StepUpGate(() => now);
  assert.equal(s.isFresh(60_000), false);
  s.record("tok", 120);
  assert.equal(s.isFresh(60_000), true);
  assert.equal(s.currentToken(), "tok");
  now = 61_000; assert.equal(s.isFresh(60_000), false);
  now = 121_000; assert.equal(s.currentToken(), null);
  s.record("t2", 100); s.reset();
  assert.equal(s.currentToken(), null);
  assert.equal(s.isFresh(1e9), false);
});

/* ---------------- session store ---------------- */

function fakeBox(over: Partial<{ available: boolean; backend: string | null }> = {}): SecretBox {
  const key = 0x5a;
  return {
    isAvailable: () => over.available ?? true,
    backend: () => (over.backend === undefined ? null : over.backend),
    encrypt: (s) => Uint8Array.from(Buffer.from(s, "utf8").map((b) => b ^ key)),
    decrypt: (d) => Buffer.from(Array.from(d).map((b) => b ^ key)).toString("utf8"),
  };
}
function fakeFile() {
  const f = { data: null as Uint8Array | null, removed: 0 };
  return { f, api: { read: () => f.data, write: (d: Uint8Array) => { f.data = d; }, remove: () => { f.data = null; f.removed++; } } };
}

test("session store: round trip, and the file never contains the token in clear", () => {
  const { f, api } = fakeFile(); const s = new SessionStore(fakeBox(), api);
  assert.equal(s.save("TOKEN-abc-123", "https://v.example"), true);
  assert.ok(!Buffer.from(f.data!).toString("utf8").includes("TOKEN-abc-123"));
  assert.equal(s.load("https://v.example"), "TOKEN-abc-123");
});

test("session store: refuses to persist without real OS encryption (unavailable or Linux basic_text)", () => {
  for (const box of [fakeBox({ available: false }), fakeBox({ backend: "basic_text" }), fakeBox({ backend: "unknown" })]) {
    const { f, api } = fakeFile(); f.data = Uint8Array.of(1, 2, 3);
    const s = new SessionStore(box, api);
    assert.equal(s.save("T", "https://v.example"), false);
    assert.equal(f.data, null, "any older file is removed too");
    assert.equal(s.load("https://v.example"), null);
    assert.ok(persistenceStatus(box).reason);
  }
  assert.equal(persistenceStatus(fakeBox({ backend: "gnome_libsecret" })).available, true);
  assert.equal(persistenceStatus(fakeBox({ backend: "kwallet5" })).available, true);
});

test("session store: a token saved for one server is never loaded for another; corrupt data is deleted", () => {
  const { f, api } = fakeFile(); const s = new SessionStore(fakeBox(), api);
  s.save("T", "https://a.example");
  assert.equal(s.load("https://b.example"), null);
  assert.equal(f.data, null);
  f.data = Uint8Array.of(9, 9, 9);
  assert.equal(s.load("https://a.example"), null);
  assert.equal(f.data, null);
});

/* ---------------- security policy ---------------- */

test("API base must be https (http only for loopback in dev)", () => {
  assert.equal(isAllowedApiBase("https://v.example"), true);
  assert.equal(isAllowedApiBase("http://v.example"), false);
  assert.equal(isAllowedApiBase("http://127.0.0.1:3000"), false);
  assert.equal(isAllowedApiBase("http://127.0.0.1:3000", true), true);
  assert.equal(isAllowedApiBase("http://evil.example", true), false);
  assert.equal(isAllowedApiBase("https://user:pw@v.example"), false);
  assert.equal(isAllowedApiBase("javascript:alert(1)"), false);
  assert.equal(normalizeApiBase("https://v.example/some/path?x=1"), "https://v.example");
  assert.throws(() => normalizeApiBase("http://v.example"));
});

test("external URLs: https + allowlisted host only", () => {
  const api = "https://v.example";
  assert.equal(isSafeExternalUrl("https://github.com/sse-web/sse-vault/releases/tag/desktop-v1.0.0", api), true);
  assert.equal(isSafeExternalUrl("https://v.example/x", api), true);
  assert.equal(isSafeExternalUrl("http://github.com/x", api), false);
  assert.equal(isSafeExternalUrl("https://github.com.evil.example/x", api), false);
  assert.equal(isSafeExternalUrl("file:///etc/passwd", api), false);
  assert.equal(isSafeExternalUrl("https://evil.example", api), false);
});

test("entry URLs: only http(s); javascript:, file:, data: are refused", () => {
  assert.equal(normalizeEntryUrl("github.com"), "https://github.com/");
  assert.equal(normalizeEntryUrl("javascript:alert(1)"), null);
  assert.equal(normalizeEntryUrl("file:///c:/x"), null);
  assert.equal(normalizeEntryUrl("data:text/html,x"), null);
  assert.equal(isSafeEntryUrl("https://u:p@x.com"), false);
});

test("navigation is limited to the packaged app; CSP forbids remote code and network from the renderer", () => {
  assert.equal(isAllowedNavigation("file:///app/renderer/index.html", "file:///app/renderer/"), true);
  assert.equal(isAllowedNavigation("https://evil.example", "file:///app/renderer/"), false);
  assert.equal(isAllowedNavigation("http://localhost:5173/x", "file:///app/renderer/", "http://localhost:5173"), true);
  const csp = contentSecurityPolicy();
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.ok(!/script-src[^;]*unsafe/.test(csp));
});

test("device label is cleaned", () => {
  assert.equal(deviceLabel("Alice-MBP.local", "darwin"), "Alice-MBP (Mac)");
  assert.equal(deviceLabel("\u0000\u202eevil", "win32"), "evil (Windows)");
  assert.equal(deviceLabel("", "linux"), "Linux PC");
});

/* ---------------- API client ---------------- */

function fakeFetch(handler: (url: string, init: any) => { status: number; body?: any; text?: string }) {
  const calls: Array<{ url: string; init: any }> = [];
  const impl = (async (url: string, init: any) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body ?? null, text: async () => r.text ?? "" } as any;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("api client: same headers as the native apps, bearer + pin token, manual redirects", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: { items: [] } }));
  const c = new VaultApiClient({ baseUrl: "https://v.example", appVersion: "1.0.0", fetchImpl: impl });
  c.setSession("SESSION"); c.setPinToken("PIN");
  await c.items();
  const h = calls[0].init.headers;
  assert.equal(calls[0].url, "https://v.example/api/vault");
  assert.equal(h.Authorization, "Bearer SESSION");
  assert.equal(h["x-vault-pin-token"], "PIN");
  assert.equal(h["x-sse-client"], "native");
  assert.equal(h["x-sse-app-version"], "1.0.0");
  assert.equal(calls[0].init.redirect, "manual");
});

test("api client: rejects insecure base URLs and unexpected redirects", async () => {
  assert.throws(() => new VaultApiClient({ baseUrl: "http://v.example", appVersion: "1" }));
  const { impl } = fakeFetch(() => ({ status: 302 }));
  const c = new VaultApiClient({ baseUrl: "https://v.example", appVersion: "1", fetchImpl: impl });
  await assert.rejects(() => c.me(), (e: any) => e instanceof ApiError && e.status === 502);
});

test("api client: 401 signals session end, 423 signals lock, PIN endpoint is exempt, network error is status 0", async () => {
  let status = 401;
  const { impl } = fakeFetch(() => ({ status, body: { error: "x" } }));
  const c = new VaultApiClient({ baseUrl: "https://v.example", appVersion: "1", fetchImpl: impl });
  let un = 0, lk = 0;
  c.handlers.onUnauthorized = () => un++; c.handlers.onLocked = () => lk++;
  await assert.rejects(() => c.me()); assert.equal(un, 1);
  await assert.rejects(() => c.pinVerify("123456")); assert.equal(un, 1, "wrong PIN is not a session problem");
  status = 423;
  await assert.rejects(() => c.items()); assert.equal(lk, 1);
  await assert.rejects(() => c.pinVerify("123456")); assert.equal(lk, 1);
  const down = new VaultApiClient({ baseUrl: "https://v.example", appVersion: "1", fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as any });
  await assert.rejects(() => down.me(), (e: any) => e.status === 0);
});

test("api client: update sends baseUpdatedAt; clearing the session also drops the PIN token", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: { ok: true } }));
  const c = new VaultApiClient({ baseUrl: "https://v.example", appVersion: "1", fetchImpl: impl });
  c.setSession("S"); c.setPinToken("P");
  await c.updateItem("abc123", { label: "x" }, "2026-01-01T00:00:00.000Z");
  assert.equal(JSON.parse(calls[0].init.body).baseUpdatedAt, "2026-01-01T00:00:00.000Z");
  c.setSession(null);
  assert.equal(c.hasPinToken(), false);
});

/* ---------------- loopback sign-in ---------------- */

function get(port: number, path: string, host?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: host ? { Host: host } : {} }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: b }));
    });
    req.on("error", reject); req.end();
  });
}

test("loopback: the login URL the desktop builds is accepted by the SERVER's validators", async () => {
  const state = newState();
  const h = await startLoopback(http, { state, timeoutMs: 2000 });
  const url = new URL(buildLoginUrl({ apiBase: "https://v.example", port: h.port, state, deviceName: "PC", platform: "windows", appVersion: "1.0.0" }));
  assert.equal(url.pathname, "/api/auth/login");
  assert.equal(url.searchParams.get("desktop"), "1");
  assert.ok(parseDesktopRedirect(url.searchParams.get("desktop_redirect")));
  assert.ok(isValidDesktopState(url.searchParams.get("desktop_state")));
  h.cancel();
});

test("loopback: full hand-off. The token is returned, the browser is redirected away from it, a replay is refused", async () => {
  const state = newState();
  const h = await startLoopback(http, { state, timeoutMs: 5000 });
  const redirect = buildDesktopRedirect(`http://127.0.0.1:${h.port}/callback`, "TOKEN/with+chars", state)!; // what the server issues
  const r = await get(h.port, redirect.replace(`http://127.0.0.1:${h.port}`, ""));
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, "/done");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.equal(await h.result, "TOKEN/with+chars");
  const replay = await get(h.port, `/callback?token=X&state=${state}`);
  assert.equal(replay.status, 410);
  const done = await get(h.port, "/done");
  assert.equal(done.status, 200);
  assert.ok(!done.body.includes("TOKEN"));
});

test("loopback: wrong state, missing token, wrong Host header and other paths are all refused and do not complete sign-in", async () => {
  const state = newState();
  const h = await startLoopback(http, { state, timeoutMs: 400 });
  assert.equal((await get(h.port, `/callback?token=T&state=${"x".repeat(state.length)}`)).status, 400);
  assert.equal((await get(h.port, `/callback?state=${state}`)).status, 400);
  assert.equal((await get(h.port, `/callback?token=T&state=${state}`, "evil.example")).status, 400, "DNS rebinding");
  assert.equal((await get(h.port, "/other")).status, 404);
  await assert.rejects(h.result, /timed out/);
});

test("loopback: cancel rejects and frees the port", async () => {
  const h = await startLoopback(http, { state: newState(), timeoutMs: 5000 });
  h.cancel();
  await assert.rejects(h.result, /cancelled/);
});

/* ---------------- updates ---------------- */

test("version comparison", () => {
  assert.ok(isNewerVersion("1.2.0", "1.1.9"));
  assert.ok(isNewerVersion("v2.0.0", "1.9.9"));
  assert.ok(!isNewerVersion("1.0.0", "1.0.0"));
  assert.ok(!isNewerVersion("1.0.0-beta.1", "1.0.0"));
  assert.ok(isNewerVersion("1.0.10", "1.0.9"));
});

const A = (platform: any, arch: any, name: string): ReleaseAsset => ({ platform, arch, name, url: `https://github.com/o/r/releases/download/t/${name}`, sizeBytes: 1 });

test("installer choice per platform/arch", () => {
  const assets = [A("win", "x64", "SSE-Vault-Setup-1.0.0.exe"), A("mac", "arm64", "SSE-Vault-1.0.0-arm64.dmg"), A("mac", "x64", "SSE-Vault-1.0.0-x64.dmg"),
    A("linux", "x64", "SSE-Vault-1.0.0.deb"), A("linux", "x64", "SSE-Vault-1.0.0.AppImage")];
  assert.equal(pickAsset(assets, "darwin", "arm64")!.name, "SSE-Vault-1.0.0-arm64.dmg");
  assert.equal(pickAsset(assets, "darwin", "x64")!.name, "SSE-Vault-1.0.0-x64.dmg");
  assert.equal(pickAsset(assets, "linux", "x64")!.name, "SSE-Vault-1.0.0.AppImage");
  assert.equal(pickAsset(assets, "win32", "x64")!.name, "SSE-Vault-Setup-1.0.0.exe");
  assert.equal(pickAsset(assets, "win32", "arm64"), null, "never offer an installer for the wrong architecture");
  assert.equal(pickAsset(assets, "freebsd", "x64"), null);
});

test("update check: newer version surfaced, URLs validated, older/failed ignored", async () => {
  const rel = (v: string, extra: any = {}) => ({ release: { available: true, version: v, releaseUrl: "https://github.com/o/r/releases/tag/desktop-v" + v, changelog: "notes", assets: [A("win", "x64", "Setup.exe")], ...extra } });
  const run = (body: any, status = 200) => checkForUpdate({ fetchImpl: fakeFetch(() => ({ status, body })).impl, apiBase: "https://v.example", currentVersion: "1.0.0", platform: "win32", arch: "x64" });
  const ok = await run(rel("1.1.0"));
  assert.equal(ok?.version, "1.1.0"); assert.ok(ok?.downloadUrl);
  assert.equal(await run(rel("1.0.0")), null);
  assert.equal(await run(rel("1.1.0"), 500), null);
  assert.equal(await run(rel("1.1.0", { releaseUrl: "https://evil.example/x" })), null, "a poisoned release URL is never shown");
  const noDl = await run(rel("1.1.0", { assets: [{ ...A("win", "x64", "Setup.exe"), url: "https://evil.example/Setup.exe" }] }));
  assert.equal(noDl?.downloadUrl, null);
});

test("server: desktop release mapping keeps desktop tags apart from Android", () => {
  const rels: any[] = [
    { tag_name: "v2.7.0", assets: [{ name: "app.apk", browser_download_url: "https://github.com/x/app.apk" }] },
    { tag_name: "desktop-v1.2.0", html_url: "https://github.com/o/r/releases/tag/desktop-v1.2.0", assets: [
      { name: "SSE-Vault-Setup-1.2.0.exe", browser_download_url: "https://github.com/x/a.exe", size: 5 },
      { name: "latest.yml", browser_download_url: "https://github.com/x/latest.yml" },
      { name: "a.exe.blockmap", browser_download_url: "https://github.com/x/b" },
      { name: "SSE-Vault-1.2.0-arm64.dmg", browser_download_url: "http://insecure/x.dmg" },
    ] },
  ];
  const r = mapDesktopRelease("o/r", rels);
  assert.equal(r.version, "1.2.0");
  assert.deepEqual(r.assets.map((a) => a.name), ["SSE-Vault-Setup-1.2.0.exe"]);
  assert.equal(mapDesktopRelease("o/r", [rels[0]]).available, false);
  assert.equal(mapDesktopRelease("o/r", [{ ...rels[1], prerelease: true }]).available, false);
  assert.deepEqual(classifyDesktopAsset("SSE-Vault-1.0.0-arm64.dmg"), { platform: "mac", arch: "arm64" });
  assert.equal(classifyDesktopAsset("notes.txt"), null);
  assert.equal(isDesktopTag("desktop-v1.0.0"), true);
  assert.equal(isDesktopTag("v2.6.2"), false);
});

/* ---------------- TOTP (RFC 6238 Appendix B) ---------------- */

function b32(buf: Buffer): string {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = 0, v = 0, out = "";
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += A[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += A[(v << (5 - bits)) & 31];
  return out;
}

test("TOTP matches the RFC 6238 test vectors (SHA1, SHA256, SHA512; 8 digits)", () => {
  const s1 = b32(Buffer.from("12345678901234567890"));
  const s256 = b32(Buffer.from("12345678901234567890123456789012"));
  const s512 = b32(Buffer.from("1234567890123456789012345678901234567890123456789012345678901234"));
  const uri = (s: string, a: string) => `otpauth://totp/x?secret=${s}&digits=8&algorithm=${a}`;
  assert.equal(totpCode(uri(s1, "SHA1"), 59_000)!.code, "94287082");
  assert.equal(totpCode(uri(s1, "SHA1"), 1111111109_000)!.code, "07081804");
  assert.equal(totpCode(uri(s256, "SHA256"), 59_000)!.code, "46119246");
  assert.equal(totpCode(uri(s512, "SHA512"), 59_000)!.code, "90693936");
  assert.equal(totpCode(s1, 59_000)!.code, "287082", "bare secret: 6 digits / 30 s / SHA1");
  assert.equal(totpCode(s1, 59_000)!.remainingSec, 1);
});

test("TOTP rejects garbage", () => {
  assert.equal(totpCode("not base32 !!", 0), null);
  assert.equal(totpCode("AAAA", 0), null, "too short to be a real secret");
  assert.equal(totpCode("otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ", 0), null);
  assert.equal(base32Decode("GEZDGNBV")!.toString(), "12345");
});

/* ---------------- vault store / search ---------------- */

test("the list given to the renderer never contains secrets", () => {
  const item = vi({ password: "PW-123", totpSecret: "JBSWY3DPEHPK3PXP", notes: "private note", customFields: [{ id: "a", label: "PIN", value: "9999", hidden: true }, { id: "b", label: "Plan", value: "pro", hidden: false }] });
  const json = JSON.stringify(toListItem(item));
  for (const secret of ["PW-123", "JBSWY3DPEHPK3PXP", "private note", "9999"]) assert.ok(!json.includes(secret), secret);
  const li = toListItem(item);
  assert.equal(li.hasPassword, true); assert.equal(li.hasTotp, true); assert.equal(li.hasNotes, true);
  assert.equal(li.customFields[1].value, "pro");
});

test("vault store: secrets are released per field; deleted/archived are hidden; clear wipes everything", () => {
  const s = new VaultStore();
  s.replaceAll([vi({ id: "a1", label: "Alpha", notes: "n", customFields: [{ id: "x", label: "k", value: "v", hidden: true }] }), vi({ id: "b1", label: "Beta", archivedAt: "2026-01-02" }), vi({ id: "c1", deletedAt: "2026-01-02" })]);
  assert.deepEqual(s.list().map((i) => i.id), ["a1"]);
  assert.deepEqual(s.list("", { includeArchived: true }).map((i) => i.id).sort(), ["a1", "b1"]);
  assert.equal(s.secret("a1", "password"), "s3cret-pw");
  assert.equal(s.secret("a1", "custom:0"), "v");
  assert.equal(s.secret("a1", "custom:5"), null);
  assert.equal(s.secret("zzz", "password"), null);
  s.clear();
  assert.equal(s.size, 0);
  assert.equal(s.secret("a1", "password"), null);
});

test("search ranks name matches above domain/user matches, supports multiple words, boosts favourites", () => {
  const items = [
    vi({ id: "1", label: "Work mail", appName: "Fastmail", domainKey: "fastmail.com", username: "git@work" }),
    vi({ id: "2", label: "GitHub", appName: "GitHub", domainKey: "github.com" }),
    vi({ id: "3", label: "Gitea", appName: "Gitea", domainKey: "gitea.io", favorite: true }),
  ].map(toListItem);
  assert.deepEqual(searchItems(items, "git").map((i) => i.id), ["3", "2", "1"]);
  assert.deepEqual(searchItems(items, "github.com").map((i) => i.id), ["2"]);
  assert.deepEqual(searchItems(items, "work mail").map((i) => i.id), ["1"]);
  assert.deepEqual(searchItems(items, "zzz"), []);
  assert.equal(searchItems(items, "").length, 3);
});

/* ---------------- IPC validators ---------------- */

test("IPC validators reject anything outside the allowlist", () => {
  assert.equal(parseId("507f1f77bcf86cd799439011"), "507f1f77bcf86cd799439011");
  assert.throws(() => parseId("../../etc"), ValidationError);
  assert.throws(() => parseId({}), ValidationError);
  assert.equal(parsePin("123456"), "123456");
  assert.throws(() => parsePin("12345"), ValidationError);
  assert.throws(() => parsePin("12345a"), ValidationError);
  assert.equal(parseCopyField("custom:3"), "custom:3");
  assert.throws(() => parseCopyField("__proto__"), ValidationError);
  assert.throws(() => parseCopyField("custom:abc"), ValidationError);
});

test("entry input: only login/note fields, valid URLs, bounded sizes", () => {
  const ok = parseItemInput({ label: " GitHub ", url: "github.com", username: "me", password: "pw", favorite: true, tags: ["a"] }, "create");
  assert.equal(ok.label, "GitHub");
  assert.equal(ok.url, "https://github.com/");
  assert.equal(ok.entryType, "login");
  for (const bad of [
    { label: "x", walletDetails: { cardNumber: "4111" } },
    { label: "x", securityCodes: ["1"] },
    { label: "x", entryType: "card" },
    { label: "x", url: "javascript:alert(1)" },
    { label: "x", password: "p".repeat(2000) },
    { label: "x", category: "hacking" },
    { label: "x", __proto__x: 1 },
    { label: "x", tags: new Array(50).fill("t") },
    { label: "x", customFields: [{ label: "a", value: "b" }, ...new Array(30).fill({ label: "a", value: "b" })] },
    "not an object",
    null,
    { password: "only a password" },
  ]) assert.throws(() => parseItemInput(bad, "create"), ValidationError, JSON.stringify(bad).slice(0, 60));
  assert.deepEqual(parseItemInput({ favorite: false }, "update"), { favorite: false });
});

/* ---------------- server-side desktop sign-in validators ---------------- */

test("server: only exact loopback callbacks are accepted (no open redirect)", () => {
  assert.equal(parseDesktopRedirect("http://127.0.0.1:53211/callback"), "http://127.0.0.1:53211/callback");
  for (const bad of [
    "http://localhost:53211/callback", "https://127.0.0.1:53211/callback", "http://127.0.0.1/callback", "http://127.0.0.1:80/callback",
    "http://127.0.0.1:53211/other", "http://127.0.0.1:53211/callback?x=1", "http://127.0.0.1:53211/callback#h",
    "http://evil.example:53211/callback", "http://127.0.0.1.evil.example:53211/callback", "http://u:p@127.0.0.1:53211/callback",
    "http://127.0.0.1:99999/callback", "//127.0.0.1:53211/callback", "", null, undefined, "javascript:alert(1)", "http://0.0.0.0:53211/callback", "http://[::1]:53211/callback",
  ]) assert.equal(parseDesktopRedirect(bad as any), null, String(bad));
});

test("server: desktop state and final redirect", () => {
  assert.ok(isValidDesktopState(newState()));
  assert.ok(!isValidDesktopState("short"));
  assert.ok(!isValidDesktopState("has spaces and !! ".repeat(3)));
  const loc = buildDesktopRedirect("http://127.0.0.1:53211/callback", "a b/+=", newState());
  assert.ok(loc && loc.startsWith("http://127.0.0.1:53211/callback?token=a%20b%2F%2B%3D&state="));
  assert.equal(buildDesktopRedirect("http://evil.example/callback", "t", newState()), null);
  assert.equal(buildDesktopRedirect("http://127.0.0.1:53211/callback", "t", "bad"), null);
  assert.equal(buildDesktopRedirect("http://127.0.0.1:53211/callback", "", newState()), null);
});
