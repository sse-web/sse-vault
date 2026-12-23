import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as lintMod from "../scripts/release/lint-repo.mjs";

const lint: any = lintMod;
const yamlOk = spawnSync("python3", ["-c", "import yaml"]).status === 0;
const skip = yamlOk ? false : "python3 with PyYAML is not available";

function validate(dir: string) {
  const r = spawnSync("python3", ["scripts/release/validate-workflows.py", "--dir", join(dir, ".github/workflows"), "--json"], { encoding: "utf8" });
  const out = JSON.parse(r.stdout || "{}");
  return { code: r.status, errors: (out.errors ?? []) as string[], warnings: (out.warnings ?? []) as string[] };
}

/** A scratch repo with the given workflow files (and optional composite actions / extra files). */
function scratch(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "wf-"));
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}
const WF = (name: string) => `.github/workflows/${name}`;
const header = `name: T\non: workflow_dispatch\npermissions:\n  contents: read\nconcurrency:\n  group: g\n`;

test("the real workflows pass static validation", { skip }, () => {
  const r = spawnSync("python3", ["scripts/release/validate-workflows.py"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /0 error\(s\)/);
});

test("validator accepts a correct small workflow", { skip }, () => {
  const root = scratch({ [WF("ok.yml")]: `${header}jobs:\n  a:\n    runs-on: ubuntu-latest\n    outputs:\n      v: \${{ steps.s.outputs.v }}\n    steps:\n      - id: s\n        run: echo "v=1" >> "$GITHUB_OUTPUT"\n  b:\n    runs-on: ubuntu-latest\n    needs: a\n    if: needs.a.outputs.v == '1'\n    steps:\n      - uses: actions/checkout@v4\n` });
  assert.deepEqual(validate(root).errors, []);
});

const BAD: Array<[string, string, RegExp]> = [
  ["dependency cycle", `${header}jobs:\n  a:\n    runs-on: x\n    needs: b\n    steps: [{run: ls}]\n  b:\n    runs-on: x\n    needs: a\n    steps: [{run: ls}]\n`, /cycle/],
  ["unknown needs", `${header}jobs:\n  a:\n    runs-on: x\n    needs: ghost\n    steps: [{run: ls}]\n`, /unknown job `ghost`/],
  ["transitive needs context", `${header}jobs:\n  a:\n    runs-on: x\n    outputs: {v: "1"}\n    steps: [{run: ls}]\n  b:\n    runs-on: x\n    needs: a\n    steps: [{run: ls}]\n  c:\n    runs-on: x\n    needs: b\n    if: needs.a.outputs.v == '1'\n    steps: [{run: ls}]\n`, /needs\.a` but does not list/],
  ["undeclared output", `${header}jobs:\n  a:\n    runs-on: x\n    steps: [{run: ls}]\n  b:\n    runs-on: x\n    needs: a\n    steps:\n      - run: echo \${{ needs.a.outputs.nope }}\n`, /no such output/],
  ["step used before defined", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo \${{ steps.later.outputs.x }}\n      - id: later\n        run: ls\n`, /before it is defined/],
  ["output of unknown step", `${header}jobs:\n  a:\n    runs-on: x\n    outputs:\n      v: \${{ steps.ghost.outputs.v }}\n    steps: [{run: ls}]\n`, /unknown step/],
  ["duplicate step ids", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - id: s\n        run: ls\n      - id: s\n        run: ls\n`, /duplicate step ids/],
  ["pull_request_target", `name: T\non: pull_request_target\npermissions: {contents: read}\njobs:\n  a:\n    runs-on: x\n    steps: [{run: ls}]\n`, /pull_request_target/],
  ["hard-coded token", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: |\n          curl -H "Authorization: token ghp_${"a".repeat(36)}" x\n`, /credential-looking/],
  ["hard-coded webhook", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: curl https://hooks.slack.com/services/T0000/B0000/abcdefgh\n`, /credential-looking/],
  ["unpinned action", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/checkout\n`, /not pinned/],
  ["missing reusable workflow", `${header}jobs:\n  a:\n    uses: ./.github/workflows/nope.yml\n`, /not found/],
  ["missing local action", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/nope\n`, /no action.yml/],
  ["no runs-on", `${header}jobs:\n  a:\n    steps: [{run: ls}]\n`, /neither `runs-on` nor `uses`/],
  ["unbalanced expression", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo \${{ github.sha\n`, /never closed/],
  ["step with nothing to do", `${header}jobs:\n  a:\n    runs-on: x\n    steps:\n      - name: nothing\n`, /neither `uses` nor `run`/],
];
for (const [label, body, re] of BAD) {
  test(`validator rejects: ${label}`, { skip }, () => {
    const r = validate(scratch({ [WF("bad.yml")]: body }));
    assert.equal(r.code, 1, label);
    assert.match(r.errors.join("\n"), re);
  });
}

test("validator checks reusable-workflow inputs and composite actions", { skip }, () => {
  const callee = `name: C\non:\n  workflow_call:\n    inputs:\n      need:\n        required: true\n        type: string\npermissions: {contents: read}\njobs:\n  j:\n    runs-on: x\n    steps: [{run: ls}]\n`;
  const caller = (w: string) => `${header}jobs:\n  a:\n    uses: ./.github/workflows/callee.yml\n${w}`;
  assert.match(validate(scratch({ [WF("callee.yml")]: callee, [WF("t.yml")]: caller("") })).errors.join(), /required input `need`/);
  assert.match(validate(scratch({ [WF("callee.yml")]: callee, [WF("t.yml")]: caller("    with:\n      need: a\n      bogus: b\n") })).errors.join(), /does not declare/);
  assert.deepEqual(validate(scratch({ [WF("callee.yml")]: callee, [WF("t.yml")]: caller("    with:\n      need: a\n") })).errors, []);
  const notCallable = `name: C\non: push\npermissions: {contents: read}\njobs:\n  j:\n    runs-on: x\n    steps: [{run: ls}]\n`;
  assert.match(validate(scratch({ [WF("callee.yml")]: notCallable, [WF("t.yml")]: caller("") })).errors.join(), /workflow_call/);
  const act = (steps: string) => `name: A\ndescription: d\nruns:\n  using: composite\n  steps:\n${steps}`;
  assert.match(validate(scratch({ [WF("t.yml")]: `${header}jobs:\n  a:\n    runs-on: x\n    steps: [{run: ls}]\n`, ".github/actions/x/action.yml": act("    - run: ls\n") })).errors.join(), /without `shell`/);
});

test("validator requires concurrency on release-style workflows", { skip }, () => {
  const noConc = `name: Release thing\non: workflow_dispatch\npermissions: {contents: read}\njobs:\n  a:\n    runs-on: x\n    steps: [{run: ls}]\n`;
  assert.match(validate(scratch({ [WF("release.yml")]: noConc })).errors.join(), /concurrency/);
});

/* ---------------------- the actual workflow graph (Phase 6 spec) ---------------------- */
function realGraph() {
  const code = "import yaml,json,sys;d=yaml.safe_load(open('.github/workflows/app-update.yml'));print(json.dumps({k:{'needs':([v.get('needs')] if isinstance(v.get('needs'),str) else v.get('needs',[])),'if':v.get('if'),'uses':v.get('uses')} for k,v in d['jobs'].items()}))";
  return JSON.parse(spawnSync("python3", ["-c", code], { encoding: "utf8" }).stdout) as Record<string, { needs: string[]; if?: string; uses?: string }>;
}

test("app-update.yml has the required graph: classify -> OTA | check_release -> (Android || Desktop) -> release", { skip }, () => {
  const g = realGraph();
  assert.deepEqual(g.classify.needs, []);
  assert.deepEqual([...g.ota_update.needs].sort(), ["classify", "verify_web"]);
  assert.match(g.ota_update.if ?? "", /== 'OTA'/);
  assert.deepEqual([...g.check_release.needs].sort(), ["classify", "verify_web"]);
  assert.match(g.check_release.if ?? "", /== 'NATIVE'/);
  assert.deepEqual([...g.android_build.needs].sort(), ["check_release", "classify", "verify_web"]);
  assert.match(g.android_build.if ?? "", /build_android == 'true'/);
  assert.ok(!("ios_build" in g), "Mobile iOS build removed");
  for (const dj of ["desktop_win_build", "desktop_mac_build", "desktop_linux_build"]) {
    assert.deepEqual([...g[dj].needs].sort(), ["check_release", "classify", "verify_web"]);
    assert.ok(!g[dj].needs.includes("android_build"), `${dj} runs in parallel with Android`);
  }
  assert.deepEqual([...g.android_aab_build.needs].sort(), ["check_release", "classify", "verify_web"]);
  assert.match(g.android_aab_build.if ?? "", /build_android_aab == 'true'/);
  assert.deepEqual([...g.publish_release.needs].sort(), ["android_aab_build", "android_build", "check_release", "classify", "desktop_linux_build", "desktop_mac_build", "desktop_win_build"]);
  assert.match(g.publish_release.if ?? "", /always\(\)/);
  assert.match(g.publish_release.if ?? "", /desktop_mac_build\.result == 'success'/);
  assert.ok(g.verify_release.needs.includes("publish_release"));
  assert.ok(!g.verify_release.needs.includes("android_build"), "verification runs even for iOS-only partial releases");
  assert.ok(g.notify_release.needs.includes("verify_release"), "only verified releases are announced");
  assert.match(g.notify_release.if ?? "", /verify_release\.result == 'success'/);
  assert.equal(g.verify_web.uses, "./.github/workflows/verify-web.yml");
  assert.match(g.verify_web.if ?? "", /!= 'NO_CHANGE'/);
  for (const j of ["ota_update", "check_release", "android_build", "desktop_win_build", "desktop_mac_build", "desktop_linux_build", "publish_release", "verify_release", "verify_web"]) {
    assert.ok(!(g[j].needs ?? []).includes("pipeline_status"), "no job waits on the final verdict");
  }
  assert.ok(g.pipeline_status.needs.length >= 9 && /always\(\)/.test(g.pipeline_status.if ?? ""));
});

test("every secret the workflows read is documented, and none is hard-coded", () => {
  const dir = ".github";
  const texts: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(join(dir, d), { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (/\.ya?ml$/.test(e.name)) texts.push(readFileSync(join(dir, d, e.name), "utf8"));
    }
  };
  walk("workflows"); walk("actions");
  const all = texts.join("\n");
  const secrets = new Set([...all.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).filter((n) => n !== "GITHUB_TOKEN"));
  const vars = new Set([...all.matchAll(/vars\.([A-Z0-9_]+)/g)].map((m) => m[1]));
  const doc = readFileSync("docs/PHASE6_RELEASE_AUTOMATION.md", "utf8");
  for (const n of [...secrets, ...vars]) assert.ok(doc.includes(`\`${n}\``), `${n} is used by a workflow but not documented`);
  assert.ok(secrets.has("EXPO_TOKEN"));
});

/* ----------------------------------- repo lint ----------------------------------- */
test("repo lint passes on the real repository", () => {
  assert.deepEqual(lint.lintRepo("."), []);
});

test("repo lint catches the failures that break builds or leak credentials", () => {
  const root = scratch({
    "src/app/api/x/route.ts": `export const dynamic = "force-dynamic";\nexport function readStoredBreach() {}\nexport async function GET() {}\n`,
    "src/app/api/y/route.ts": `export { GET } from "../x/route";\nexport const FREQUENCY_MS = 1;\n`,
    "src/app/api/ok/route.ts": `export const runtime = "nodejs";\nexport const maxDuration = 60;\nexport async function POST() {}\nexport async function DELETE() {}\n`,
    "android/app/release.keystore": "binary",
    "config/notes.md": `token: ghp_${"b".repeat(36)}\n`,
    "package.json": "{ not json",
  });
  const errors = lint.lintRepo(root).join("\n");
  assert.match(errors, /x\/route\.ts: Next\.js route files may not export readStoredBreach/);
  assert.match(errors, /y\/route\.ts: .*FREQUENCY_MS/);
  assert.doesNotMatch(errors, /api\/ok\/route/);
  assert.doesNotMatch(errors, /api\/y\/route\.ts: .*GET/, "re-exporting a handler is allowed");
  assert.match(errors, /release\.keystore: signing\/credential file/);
  assert.match(errors, /GitHub token/);
  assert.match(errors, /package\.json: invalid JSON/);
  assert.deepEqual(lint.routeExports("export const a=1;\nexport async function GET(){}\nexport { B as C, D };"), ["a", "GET", "C", "D"]);
});
