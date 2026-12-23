import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as manifestMod from "../scripts/release/release-manifest.mjs";
import * as otaMod from "../scripts/release/ota-state.mjs";
import * as easMod from "../scripts/release/parse-eas-update.mjs";
import * as artifactMod from "../scripts/release/verify-artifact.mjs";
import * as deployMod from "../scripts/release/verify-deployment.mjs";
import * as notifyMod from "../scripts/release/release-notify.mjs";
import * as libMod from "../scripts/release/lib.mjs";

// The scripts are plain JS (no types); treat them as `any` so the tests stay readable.
const M: any = manifestMod, O: any = otaMod, E: any = easMod, A: any = artifactMod, D: any = deployMod, N: any = notifyMod, L: any = libMod;

const tmp = () => mkdtempSync(join(tmpdir(), "p6-"));
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Minimal stored (uncompressed) zip so artifact checks can be tested without a zip dependency. */
function makeZip(names: string[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const n = Buffer.from(name);
    const data = Buffer.from("x");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += local.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

/* -------------------------------- manifest -------------------------------- */
test("release manifest: generated, valid, checksummed, verifiable, tamper-evident", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "SSE-Vault-2.7.0.apk"), Buffer.alloc(2048, 1));
  writeFileSync(join(dir, "SSE-Vault-2.7.0.ipa"), Buffer.alloc(4096, 2));
  const m = await M.buildManifest({
    version: "2.7.0", tag: "v2.7.0", channel: "production", commit: "0123456789abcdef0123456789abcdef01234567", repo: "o/r",
    notesText: "## Changes\n- x", policy: { minSupportedVersion: { android: "2.6.0", ios: null } },
    artifacts: [
      { platform: "android", kind: "apk", path: join(dir, "SSE-Vault-2.7.0.apk"), runtimeVersion: "2.6.0" },
      { platform: "ios", kind: "ipa", path: join(dir, "SSE-Vault-2.7.0.ipa"), runtimeVersion: "2.6.0" },
    ],
  });
  assert.deepEqual(M.validateManifest(m), []);
  const apk = m.artifacts[0];
  assert.equal(apk.filename, "SSE-Vault-2.7.0.apk");
  assert.equal(apk.sha256, sha(Buffer.alloc(2048, 1)));
  assert.equal(apk.minSupportedVersion, "2.6.0");
  assert.equal(m.artifacts[1].minSupportedVersion, null, "policy null = not enforced, never invented");
  assert.equal(apk.downloadUrl, "https://github.com/o/r/releases/download/v2.7.0/SSE-Vault-2.7.0.apk");
  assert.equal(m.release.notes.url, "https://github.com/o/r/releases/tag/v2.7.0");
  assert.match(M.checksumsText(m), new RegExp(`^${apk.sha256}  SSE-Vault-2.7.0.apk$`, "m"));
  assert.deepEqual(await M.verifyManifestFiles(m, dir), []);
  writeFileSync(join(dir, "SSE-Vault-2.7.0.apk"), Buffer.alloc(2048, 9));
  assert.match((await M.verifyManifestFiles(m, dir))[0], /sha256 mismatch/);
});

test("release manifest validation rejects bad data", async () => {
  const good = {
    schemaVersion: 1, product: "sse-vault",
    release: { version: "1.2.3", tag: "v1.2.3", date: new Date().toISOString(), channel: "production", commit: "abcdef1", type: "native", notes: { url: "https://x/y", sha256: null } },
    artifacts: [{ platform: "android", kind: "apk", filename: "a.apk", sha256: "a".repeat(64), sizeBytes: 5, minSupportedVersion: "1.0.0" }],
  };
  assert.deepEqual(M.validateManifest(good), []);
  const bad = (mut: (m: any) => void) => { const c = JSON.parse(JSON.stringify(good)); mut(c); return M.validateManifest(c).join("|"); };
  assert.match(bad((m) => { m.release.version = "1.2"; }), /release.version/);
  assert.match(bad((m) => { m.release.commit = "zz"; }), /commit/);
  assert.match(bad((m) => { m.artifacts[0].sha256 = "nope"; }), /sha256/);
  assert.match(bad((m) => { m.artifacts[0].filename = "../a.apk"; }), /bare file name/);
  assert.match(bad((m) => { m.artifacts[0].minSupportedVersion = "9.0.0"; }), /newer than the release/);
  assert.match(bad((m) => { m.artifacts = []; }), /non-empty/);
  assert.match(bad((m) => { m.artifacts.push(m.artifacts[0]); }), /duplicates/);
  assert.match(bad((m) => { m.artifacts[0].platform = "amiga"; }), /platform/);
  assert.match(bad((m) => { m.schemaVersion = 2; }), /schemaVersion/);
});

test("desktop manifests may list several installers per platform (arm64 + x64)", async () => {
  const dir = tmp();
  const a = join(dir, "SSE-Vault-1.0.0-mac-arm64.dmg"), b = join(dir, "SSE-Vault-1.0.0-mac-x64.dmg");
  writeFileSync(a, "a"); writeFileSync(b, "bb");
  const m = await M.buildManifest({ version: "1.0.0", tag: "desktop-v1.0.0", commit: "abcdef1", repo: "o/r", artifacts: [{ platform: "macos", kind: "installer", path: a }, { platform: "macos", kind: "installer", path: b }] });
  assert.deepEqual(M.validateManifest(m), []);
});

test("OTA manifest identifies the update group, not a file", () => {
  const m = M.buildOtaManifest({ version: "2.7.1", channel: "production", runtimeVersion: "2.6.0", groupId: "11111111-2222-3333-4444-555555555555", updateIds: { android: "aaaaaaaa-0000-0000-0000-000000000000" }, platforms: ["android", "ios"], commit: "abcdef1", repo: "o/r", tag: "ota-v2.7.1-9" });
  assert.deepEqual(M.validateManifest(m), []);
  assert.equal(m.release.type, "ota");
  assert.equal(m.artifacts[0].filename, null);
  assert.equal(m.artifacts[0].minSupportedVersion, "2.6.0", "OTA only reaches binaries of this runtime");
  assert.equal(m.artifacts[1].updateId, null);
});

/* -------------------------------- OTA state ------------------------------- */
const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
function history() {
  let s = O.emptyState("production");
  for (const [n, v] of [[1, "2.6.1"], [2, "2.6.2"], [3, "2.6.3"]] as const) {
    s = O.recordPublish(s, { groupId: G(n), version: v, runtimeVersion: "2.6.0", commit: "abc" + n, publishedAt: `2025-01-0${n}T00:00:00Z` });
  }
  return s;
}

test("OTA state tracks versions and the serving group", () => {
  const s = history();
  assert.equal(s.servingGroupId, G(3));
  assert.deepEqual(s.history.map((h: any) => h.version), ["2.6.3", "2.6.2", "2.6.1"], "newest first");
  assert.ok(s.history.every((h: any) => h.status === "published"));
  assert.equal(O.recordPublish(s, { groupId: G(3), version: "2.6.3", runtimeVersion: "2.6.0" }).history.length, 3, "republishing the same group does not duplicate");
});

test("rollback target is the newest VERIFIED earlier update for the same runtime", () => {
  let s = history();
  s = O.markStatus(s, G(1), "verified");
  s = O.markStatus(s, G(2), "failed");
  s = O.markStatus(s, G(3), "failed");
  const plan = O.planRollback(s, { runtimeVersion: "2.6.0" });
  assert.ok(plan.ok);
  assert.equal(plan.target.groupId, G(1), "skips the failed 2.6.2 and the serving 2.6.3");
  const none = O.planRollback(O.markStatus(history(), G(1), "failed"), { runtimeVersion: "2.6.0" });
  assert.equal(none.ok, false);
  assert.match(none.reason, /embedded/);
  const otherRuntime = O.planRollback(s, { runtimeVersion: "3.0.0" });
  assert.equal(otherRuntime.ok, false, "never roll back across runtime versions");
});

test("specific-group rollback refuses unknown, failed, wrong-runtime and already-served groups", () => {
  let s = history();
  s = O.markStatus(s, G(1), "verified");
  s = O.markStatus(s, G(2), "failed");
  assert.equal(O.planRollback(s, { runtimeVersion: "2.6.0", groupId: G(1) }).ok, true);
  assert.match(O.planRollback(s, { runtimeVersion: "2.6.0", groupId: G(2) }).reason, /FAILED/);
  assert.match(O.planRollback(s, { runtimeVersion: "2.6.0", groupId: G(9) }).reason, /not in the recorded history/);
  assert.match(O.planRollback(s, { runtimeVersion: "2.6.0", groupId: G(3) }).reason, /already the one being served/);
  assert.match(O.planRollback(s, { runtimeVersion: "9.9.9", groupId: G(1) }).reason, /runtime/);
  assert.match(O.planRollback(s, { runtimeVersion: "2.6.0", groupId: G(1) }).warning ?? "", /^$/);
});

test("applying a rollback marks the bad group and records the republish", () => {
  let s = O.markStatus(O.markStatus(history(), G(1), "verified"), G(3), "failed");
  s = O.applyRollback(s, { fromGroupId: G(3), toGroupId: G(1), republishedGroupId: G(7), mode: "previous-good" });
  assert.equal(s.servingGroupId, G(7));
  assert.equal(s.history.find((h: any) => h.groupId === G(3)).status, "rolled_back");
  const re = s.history.find((h: any) => h.groupId === G(7));
  assert.equal(re.version, "2.6.1", "the republish carries the restored version");
  assert.match(re.note, /Republish of/);
});

test("EAS rollback commands are built in one reviewed place", () => {
  assert.deepEqual(O.easRepublishArgs({ groupId: G(1), message: "m" }), ["update:republish", "--group", G(1), "--message", "m", "--non-interactive", "--json"]);
  assert.ok(O.easEmbeddedArgs({ channel: "production", runtimeVersion: "2.6.0", message: "m" }).includes("update:roll-back-to-embedded"));
  assert.throws(() => O.markStatus(history(), G(1), "bogus"), /Invalid status/);
  assert.throws(() => O.markStatus(history(), G(9), "verified"), /Unknown update group/);
});

/* ------------------------------ EAS output parse ------------------------------ */
test("EAS update output is parsed defensively", () => {
  const g = G(5);
  const arr = [{ id: "a-android", group: g, platform: "android", runtimeVersion: "2.6.0", branch: "production" }, { id: "a-ios", group: g, platform: "ios", runtimeVersion: "2.6.0" }];
  const r = E.parseEasUpdate(JSON.stringify(arr));
  assert.equal(r.groupId, g);
  assert.deepEqual(r.platforms, ["android", "ios"]);
  assert.equal(r.runtimeVersion, "2.6.0");
  assert.deepEqual(r.updateIds, { android: "a-android", ios: "a-ios" });
  assert.equal(E.parseEasUpdate(JSON.stringify({ updates: arr })).groupId, g);
  assert.equal(E.parseEasUpdate(`Publishing...\nUploaded 3 assets\n${JSON.stringify(arr)}\n`).groupId, g, "progress lines before the JSON are tolerated");
  assert.throws(() => E.parseEasUpdate("[]"), /exactly one update group/);
  assert.throws(() => E.parseEasUpdate(JSON.stringify([{ group: G(1) }, { group: G(2) }])), /exactly one/);
  assert.throws(() => E.parseEasUpdate(JSON.stringify([{ group: "not-a-uuid" }])), /UUID/);
  assert.throws(() => E.parseEasUpdate("no json here"), /No JSON/);
});

/* ------------------------------ artifact checks ------------------------------ */
test("APK and IPA structure checks", () => {
  const dir = tmp();
  const apk = join(dir, "SSE-Vault-1.0.0.apk"), ipa = join(dir, "SSE-Vault-1.0.0.ipa");
  writeFileSync(apk, makeZip(["AndroidManifest.xml", "classes.dex", "res/a.png"]));
  writeFileSync(ipa, makeZip(["Payload/SSE.app/Info.plist", "Payload/SSE.app/embedded.mobileprovision"]));
  assert.ok(A.verifyArtifact({ file: apk, kind: "apk", minSize: 10, expectName: "SSE-Vault-1.0.0.apk" }).ok);
  const ok = A.verifyArtifact({ file: ipa, kind: "ipa", minSize: 10 });
  assert.ok(ok.ok && ok.warnings.length === 0);

  const noDex = join(dir, "b.apk"); writeFileSync(noDex, makeZip(["AndroidManifest.xml"]));
  assert.match(A.verifyArtifact({ file: noDex, kind: "apk", minSize: 10 }).errors.join(), /classes.dex/);
  const stub = join(dir, "c.apk"); writeFileSync(stub, "not a zip at all, just text");
  assert.match(A.verifyArtifact({ file: stub, kind: "apk", minSize: 10 }).errors.join(), /not a readable zip/);
  assert.match(A.verifyArtifact({ file: apk, kind: "apk", minSize: 10_000_000 }).errors.join(), /stub/);
  assert.match(A.verifyArtifact({ file: apk, kind: "apk", minSize: 10, expectName: "other.apk" }).errors.join(), /expected other.apk/);
  assert.match(A.verifyArtifact({ file: apk, kind: "ipa", minSize: 10 }).errors.join(), /extension/);
  assert.equal(A.verifyArtifact({ file: join(dir, "missing.apk"), kind: "apk" }).ok, false);
  const noPlist = join(dir, "d.ipa"); writeFileSync(noPlist, makeZip(["Payload/x.txt"]));
  assert.match(A.verifyArtifact({ file: noPlist, kind: "ipa", minSize: 10 }).errors.join(), /Info.plist/);
  const noProv = join(dir, "e.ipa"); writeFileSync(noProv, makeZip(["Payload/SSE.app/Info.plist"]));
  assert.equal(A.verifyArtifact({ file: noProv, kind: "ipa", minSize: 10 }).warnings.length, 1);
  assert.throws(() => A.listZipEntries(Buffer.from("junk")), /Not a zip/);
});

/* ------------------------- deployment verification ------------------------- */
type Route = { status?: number; body?: unknown; headers?: Record<string, string> };
function fakeFetch(routes: Record<string, Route | ((init?: any) => Route)>) {
  const calls: string[] = [];
  const f = async (url: string, init: any = {}) => {
    const key = `${(init.method || "GET").toUpperCase()} ${url}`;
    calls.push(key);
    const r = routes[key] ?? routes[`* ${new URL(url).pathname}`];
    const route = typeof r === "function" ? r(init) : r;
    if (!route) return new Response("not found", { status: 404 });
    const body = typeof route.body === "string" || route.body instanceof Uint8Array ? (route.body as any) : JSON.stringify(route.body ?? {});
    return new Response(body, { status: route.status ?? 200, headers: { "content-type": "application/json", ...(route.headers ?? {}) } });
  };
  return Object.assign(f, { calls });
}

const BASE = "https://vault.example";
const healthy = { ok: true, database: "connected", deployment: { commit: "abc1234" }, config: { hasAppUrl: true, hasSessionSecret: true, hasVaultEncryptionSecret: true, hasMongoUri: true, hasSseClientId: true, hasSseClientSecret: true } };
function goodWeb(over: Record<string, Route> = {}) {
  const r: Record<string, Route> = {
    [`GET ${BASE}/api/health`]: { body: healthy, headers: { "cache-control": "no-store" } },
    [`GET ${BASE}/sign-in`]: { body: "<html></html>", headers: { "content-type": "text/html; charset=utf-8" } },
    [`GET ${BASE}/api/endpoints`]: { body: { routes: [] } },
    [`GET ${BASE}/api/me`]: { body: { authenticated: false } },
    [`GET ${BASE}/api/apk/latest`]: { body: { release: { version: "2.7.0" } } },
    [`GET ${BASE}/api/desktop/latest`]: { body: { release: null } },
    [`GET ${BASE}/api/s/AAAAAAAAAAAAAAAAAAAAAA`]: { status: 404, body: { available: false } },
    [`POST ${BASE}/api/s/AAAAAAAAAAAAAAAAAAAAAA/access`]: { status: 404, body: { code: "UNAVAILABLE" } },
    [`GET ${BASE}/s/AAAAAAAAAAAAAAAAAAAAAA`]: { body: "<html></html>", headers: { "content-type": "text/html", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow, noarchive" } },
  };
  for (const p of D.PROTECTED_PATHS) r[`GET ${BASE}${p}`] = { status: 401, body: { error: "Unauthorized" } };
  return { ...r, ...over };
}
const run = (checks: any[], opts: any = {}) => D.runChecks(checks, { sleep: async () => {}, ...opts });

test("web verification passes for a healthy, correctly protected deployment", async () => {
  const f = fakeFetch(goodWeb());
  const rep = await run(D.webChecks({ baseUrl: BASE, expectCommit: "abc1234def", expectApkVersion: "2.7.0", fetchImpl: f }));
  assert.equal(rep.ok, true, JSON.stringify(rep.failed));
  assert.ok(rep.results.length >= 9);
  assert.ok(f.calls.every((c: string) => !/authorization/i.test(c)), "no credentials are sent to the app");
});

test("web verification fails loudly for every kind of broken deployment", async () => {
  const failing = async (over: Record<string, Route>, extra: any = {}) =>
    run(D.webChecks({ baseUrl: BASE, fetchImpl: fakeFetch(goodWeb(over)), ...extra }));
  const idsOf = (r: any) => r.failed.map((x: any) => x.id).sort();

  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/api/health`]: { status: 503, body: { ok: false, dbError: "ECONNREFUSED" } } })), ["health"]);
  const missing = await failing({ [`GET ${BASE}/api/health`]: { body: { ...healthy, config: { ...healthy.config, hasVaultEncryptionSecret: false } }, headers: { "cache-control": "no-store" } } });
  assert.match(missing.failed[0].detail, /hasVaultEncryptionSecret/);
  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/api/vault`]: { status: 200, body: { items: [] } } })), ["auth-required"], "an unauthenticated 200 is an auth bypass");
  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/api/vault/devices`]: { status: 500 } })), ["auth-required"]);
  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/s/AAAAAAAAAAAAAAAAAAAAAA`]: { body: "x", headers: { "content-type": "text/html" } } })), ["share-hardening"]);
  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/api/me`]: { body: { authenticated: true } } })), ["session-probe"]);
  assert.deepEqual(idsOf(await failing({}, { expectCommit: "deadbee" })), ["commit"]);
  assert.deepEqual(idsOf(await failing({ [`GET ${BASE}/api/health`]: { body: healthy, headers: {} } })), ["health"], "cacheable health is rejected");
});

test("release updater version mismatch is required; generic updater probe remains informational", async () => {
  const rep = await run(D.webChecks({ baseUrl: BASE, expectApkVersion: "9.9.9", fetchImpl: fakeFetch(goodWeb()) }));
  assert.equal(rep.ok, false);
  assert.equal(rep.results.find((r: any) => r.id === "apk-latest").status, "fail");
  const generic = await run(D.webChecks({ baseUrl: BASE, fetchImpl: fakeFetch(goodWeb({ [`GET ${BASE}/api/apk/latest`]: { status: 500 } })) }));
  assert.equal(generic.ok, true);
  assert.equal(generic.results.find((r: any) => r.id === "apk-latest").required, false);
  assert.equal(generic.results.find((r: any) => r.id === "apk-latest").status, "warn");
  assert.match(D.renderMarkdown("x", generic), /VERIFIED.*\n[\s\S]*informational warning/);
  const bad = await run(D.webChecks({ baseUrl: BASE, fetchImpl: fakeFetch(goodWeb({ [`GET ${BASE}/api/vault`]: { status: 200 } })) }));
  assert.match(D.renderMarkdown("x", bad), /NOT VERIFIED/);
  assert.match(D.renderMarkdown("x", bad), /must not be treated as successful/);
  assert.equal((await run(D.webChecks({ baseUrl: "http://vault.example", fetchImpl: fakeFetch({}) }))).failed.some((f: any) => f.id === "https"), true);
});

test("checks retry while a deployment propagates, then settle", async () => {
  let n = 0;
  const f = fakeFetch(goodWeb({ [`GET ${BASE}/api/health`]: undefined as any }));
  const routes = goodWeb();
  const flaky = fakeFetch({ ...routes, [`GET ${BASE}/api/health`]: () => (++n < 3 ? { status: 503, body: { ok: false } } : { body: healthy, headers: { "cache-control": "no-store" } }) });
  const rep = await run(D.webChecks({ baseUrl: BASE, fetchImpl: flaky }), { retries: 5, delayMs: 1 });
  assert.equal(rep.results.find((r: any) => r.id === "health").status, "pass");
  assert.ok(n >= 3);
  void f;
  const never = await run([{ id: "x", name: "x", run: async () => ({ status: "fail", detail: "no" }) }], { retries: 2 });
  assert.equal(never.ok, false);
});

test("OTA verification: publish record, platforms, runtime, and the served-update probe", async () => {
  const g = G(5);
  const publish = JSON.stringify([{ id: "u-a", group: g, platform: "android", runtimeVersion: "2.6.0" }, { id: "u-i", group: g, platform: "ios", runtimeVersion: "2.6.0" }]);
  const base = { publishText: publish, runtimeVersion: "2.6.0", platforms: ["android", "ios"], projectId: "proj", channel: "production", expectUpdateIds: { android: "u-a", ios: "u-i" } };
  const served = (id: string) => `--b\r\ncontent-type: application/json\r\n\r\n{"id":"${id}-0000-0000-0000-000000000000","createdAt":"x"}\r\n--b--`;
  const a = "11111111", i = "22222222";
  const ok = await run(D.otaChecks({ ...base, expectUpdateIds: { android: `${a}-0000-0000-0000-000000000000`, ios: `${i}-0000-0000-0000-000000000000` }, probe: "required", viewText: g, fetchImpl: async (_u: string, init: any) => new Response(served(init.headers["expo-platform"] === "android" ? a : i), { status: 200 }) }));
  assert.equal(ok.ok, true, JSON.stringify(ok.failed));
  assert.equal(ok.results.length, 4);

  const missingIos = await run(D.otaChecks({ ...base, publishText: JSON.stringify([{ id: "u-a", group: g, platform: "android", runtimeVersion: "2.6.0" }]), probe: "off" }));
  assert.match(missingIos.failed[0].detail, /ios/);
  const wrongRuntime = await run(D.otaChecks({ ...base, runtimeVersion: "2.7.0", probe: "off" }));
  assert.match(wrongRuntime.failed[0].detail, /runtime/);
  const noView = await run(D.otaChecks({ ...base, viewText: "something else", probe: "off" }));
  assert.equal(noView.failed[0].id, "ota-group-exists");

  const stale = (probe: string) => run(D.otaChecks({ ...base, probe, fetchImpl: async () => new Response(served("99999999"), { status: 200 }) }));
  assert.equal((await stale("required")).ok, false, "the channel serves a different update");
  const warn = await stale("warn");
  assert.equal(warn.ok, true, "a probe I could not confirm is informational unless required");
  assert.ok(warn.results.some((r: any) => r.status === "warn"));
  const none = await run(D.otaChecks({ ...base, probe: "required", fetchImpl: async () => new Response(null, { status: 204 }) }));
  assert.match(none.failed[0].detail, /no update is being served/);
});

test("release verification compares GitHub assets with the manifest", async () => {
  const apk = Buffer.alloc(3000, 7), ipa = Buffer.alloc(5000, 8);
  const manifest = { artifacts: [
    { platform: "android", kind: "apk", filename: "a.apk", sha256: sha(apk), sizeBytes: apk.length },
    { platform: "ios", kind: "ipa", filename: "a.ipa", sha256: sha(ipa), sizeBytes: ipa.length },
  ] };
  const assets = (over: any = {}) => [
    { name: "a.apk", size: apk.length, browser_download_url: "https://dl/a.apk", url: "https://api/a.apk" },
    { name: "a.ipa", size: ipa.length, browser_download_url: "https://dl/a.ipa", url: "https://api/a.ipa" },
    { name: "release-manifest.json", size: 10, browser_download_url: "https://dl/m", url: "u" },
    { name: "SHA256SUMS.txt", size: 10, browser_download_url: "https://dl/s", url: "u" },
  ].filter((x) => !over.drop?.includes(x.name)).map((x) => ({ ...x, ...(over.patch?.[x.name] ?? {}) }));
  const make = (release: any, files: Record<string, Buffer> = { "https://dl/a.apk": apk, "https://dl/a.ipa": ipa }) =>
    async (url: string) => {
      if (url.startsWith("https://api.github.com/repos/o/r/releases/tags/")) return new Response(JSON.stringify(release), { status: 200 });
      const b = files[url];
      return b ? new Response(b as unknown as BodyInit) : new Response("nope", { status: 404 });
    };
  const go = (release: any, files?: any, extra: any = {}) =>
    run(D.releaseChecks({ repo: "o/r", tag: "v1", manifest, fetchImpl: make(release, files), ...extra }));

  const good = await go({ draft: false, prerelease: false, html_url: "https://gh/r", assets: assets() });
  assert.equal(good.ok, true, JSON.stringify(good.failed));
  assert.equal((await go({ draft: true, prerelease: false, assets: assets() })).failed[0].id, "release-published");
  assert.match((await go({ draft: false, prerelease: false, assets: assets({ drop: ["a.ipa"] }) })).failed.map((f: any) => f.detail).join(), /a.ipa missing/);
  assert.match((await go({ draft: false, prerelease: false, assets: assets({ drop: ["release-manifest.json"] }) })).failed[0].detail, /release-manifest.json missing/);
  assert.match((await go({ draft: false, prerelease: false, assets: assets({ patch: { "a.apk": { size: 1 } } }) })).failed[0].detail, /1 bytes on GitHub/);
  const corrupt = await go({ draft: false, prerelease: false, assets: assets() }, { "https://dl/a.apk": Buffer.alloc(3000, 1), "https://dl/a.ipa": ipa });
  assert.match(corrupt.failed[0].detail, /sha256/);
  const skipHash = await go({ draft: false, prerelease: false, assets: assets() }, {}, { skipHash: true });
  assert.equal(skipHash.ok, true);
});

/* -------------------------------- notifications ------------------------------- */
const msgManifest = { release: { version: "2.7.0", date: "2025-01-01T00:00:00Z", channel: "production", type: "native" }, artifacts: [{ platform: "android" }, { platform: "ios" }, { platform: "android" }] };

test("notification: content, platforms, excerpt, webhook flavours", () => {
  const m = N.buildMessage({ manifest: msgManifest, releaseUrl: "https://gh/r", notesMarkdown: "## What's new\n- **Wallet** improvements\n- `Folders`\n" + "x".repeat(2000) });
  assert.deepEqual(m.platforms, ["Android", "iOS"]);
  assert.match(m.title, /2\.7\.0 released/);
  assert.ok(m.notes.length <= 604 && !m.notes.includes("**") && !m.notes.includes("`"));
  assert.match(N.buildMessage({ manifest: { ...msgManifest, release: { ...msgManifest.release, type: "ota" } }, releaseUrl: "u" }).title, /instant update/);
  assert.ok(N.formatPayload("https://discord.com/api/webhooks/1/abc", m).embeds[0].fields[0].value.includes("Android"));
  assert.ok(N.formatPayload("https://hooks.slack.com/services/T/B/x", m).blocks.length === 2);
  assert.equal(N.formatPayload("https://example.com/hook", m).event, "release.published");
  assert.equal(N.notesExcerpt("", 100), "");
});

test("notification: duplicate protection and secret redaction", () => {
  assert.equal(N.shouldNotify(["a.apk"]), true);
  assert.equal(N.shouldNotify(["a.apk", N.MARKER_NAME]), false);
  const hook = "https://discord.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz0123456789";
  const dirty = `see ${hook} and ghp_${"a".repeat(36)} and -----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY----- token ${"Z".repeat(30)}`;
  const clean = L.redact(dirty, [hook]);
  for (const s of [hook, "ghp_", "BEGIN PRIVATE KEY", "MIIB"]) assert.ok(!clean.includes(s), s);
  assert.equal(L.redact("custom-secret-value", ["custom-secret-value"]), "[redacted]");
  assert.equal(L.redact("short", ["abc"]), "short", "very short values are not treated as secrets");
});

test("notification delivery retries server errors only and never throws", async () => {
  const sleeps: number[] = [];
  const mk = (statuses: number[]) => { let i = 0; return async () => { const st = statuses[Math.min(i++, statuses.length - 1)]; return new Response(st === 204 ? null : "", { status: st }); }; };
  const sleep = async (ms: number) => { sleeps.push(ms); };
  assert.deepEqual(await N.send({ webhookUrl: "https://x", payload: {}, fetchImpl: mk([500, 502, 204]), sleep }), { ok: true, status: 204 });
  assert.equal(sleeps.length, 2);
  assert.deepEqual(await N.send({ webhookUrl: "https://x", payload: {}, fetchImpl: mk([404]), sleep }), { ok: false, status: 404 }, "client errors are not retried");
  assert.deepEqual(await N.send({ webhookUrl: "https://x", payload: {}, fetchImpl: async () => { throw new Error("net"); }, sleep, attempts: 2 }), { ok: false, status: 0 });
});

/* ----------------------------------- lib ----------------------------------- */
test("shared helpers", () => {
  assert.equal(L.compareSemver("2.6.0", "2.10.0"), -1);
  assert.equal(L.compareSemver("2.6.0", "2.6.0"), 0);
  assert.throws(() => L.compareSemver("2.6", "2.6.0"));
  assert.deepEqual(L.parseArgs(["cmd", "--a", "1", "--m", "x", "--m", "y", "--flag"], { multi: ["m"], bool: ["flag"] }), { _: ["cmd"], a: "1", m: ["x", "y"], flag: true });
  const dir = tmp();
  const p = join(dir, "f"); writeFileSync(p, "hello");
  return L.sha256File(p).then((h: string) => assert.equal(h, sha("hello")));
});
