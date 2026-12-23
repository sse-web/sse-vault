import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { contentSecurityPolicy } from "../desktop/src/core/security-policy";
import { CH } from "../desktop/src/core/ipc";

const root = join(__dirname, "..", "desktop");
const read = (p: string) => readFileSync(join(root, p), "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const rendererFiles = walk(join(root, "src", "renderer")).filter((f) => /\.(tsx?|html)$/.test(f));
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("renderer HTML carries exactly the policy from security-policy.ts, with no remote resources", () => {
  const html = read("src/renderer/index.html");
  const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  assert.ok(meta, "CSP meta tag present");
  assert.equal(meta![1], contentSecurityPolicy());
  assert.ok(!/(src|href)="https?:\/\//.test(html), "no remote scripts, styles or fonts");
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), "no inline scripts");
});

test("the renderer never touches the network, storage, Node or Electron directly", () => {
  const forbidden: Array<[RegExp, string]> = [
    [/\bfetch\s*\(/, "fetch"], [/XMLHttpRequest/, "XMLHttpRequest"], [/\bWebSocket\b/, "WebSocket"], [/\bEventSource\b/, "EventSource"],
    [/localStorage|sessionStorage|indexedDB|document\.cookie/, "browser storage"],
    [/require\s*\(/, "require"], [/from\s+["']electron["']/, "electron import"], [/from\s+["']node:/, "node import"],
    [/dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write/, "HTML injection"], [/\beval\s*\(|new Function\s*\(/, "eval"],
    [/window\.open\s*\(|location\.href\s*=/, "navigation"],
  ];
  for (const f of rendererFiles) {
    const src = stripComments(readFileSync(f, "utf8"));
    for (const [re, what] of forbidden) assert.ok(!re.test(src), `${f.replace(root, "desktop")} must not use ${what}`);
  }
});

test("BrowserWindow is created with context isolation, sandbox and no Node integration", () => {
  const main = read("src/main/index.ts");
  for (const needle of ["contextIsolation: true", "nodeIntegration: false", "sandbox: true", "webSecurity: true", "allowRunningInsecureContent: false", "devTools: isDev"]) {
    assert.ok(main.includes(needle), needle);
  }
  assert.ok(!/nodeIntegration:\s*true|contextIsolation:\s*false|sandbox:\s*false|webSecurity:\s*false|enableRemoteModule/.test(main));
  assert.ok(main.includes("app.enableSandbox()"));
  assert.ok(main.includes('setWindowOpenHandler(() => ({ action: "deny" }))'));
  assert.ok(main.includes("will-navigate") && main.includes("will-attach-webview"));
  assert.ok(main.includes("setPermissionRequestHandler"));
});

test("production builds cannot be pointed at another server by a config file or env var", () => {
  const main = read("src/main/index.ts");
  assert.match(main, /const override = isDev \? process\.env\[DEV_API_ENV\] : undefined;/);
  assert.ok(!/api(Base|_base)/i.test(read("src/core/config.ts")), "API base is not a user setting");
});

test("every IPC channel has exactly one handler in the main process (and nothing else is registered)", () => {
  const main = read("src/main/index.ts");
  const handled = [...main.matchAll(/handle\(CH\.(\w+)/g)].map((m) => m[1]);
  const direct = [...main.matchAll(/ipcMain\.on\(CH\.(\w+)/g)].map((m) => m[1]);
  const pushOnly = new Set(["event", "command"]); // main -> renderer
  const declared = Object.keys(CH).filter((k) => !pushOnly.has(k));
  assert.deepEqual([...handled, ...direct].sort(), declared.sort());
  assert.equal(new Set(handled).size, handled.length, "no channel handled twice");
  assert.ok(!/ipcMain\.handle\(\s*["'`]/.test(main), "channels come from the CH table, never string literals");
});

test("IPC handlers only answer our own window", () => {
  const main = read("src/main/index.ts");
  assert.match(main, /event\.sender !== win\.webContents/);
});

test("the preload script is a plain allowlist: it imports nothing but electron and the contract, exposes no generic channel", () => {
  const pre = stripComments(read("src/preload/index.ts"));
  const imports = [...pre.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ["../core/controller", "../core/ipc", "electron"].sort());
  const exposed = [...pre.matchAll(/exposeInMainWorld\(([^)]*)\)/g)].map((m) => m[1].replace(/\s+/g, ""));
  assert.deepEqual(exposed, ['"sse",api'], "exactly one object is exposed: the fixed API table");
  const apiBlock = pre.slice(pre.indexOf("const api"), pre.indexOf("contextBridge.exposeInMainWorld"));
  assert.ok(!/\b(invoke|send|sendSync|postMessage)\s*:/.test(apiBlock), "no raw channel passthrough in the API table");
  for (const name of Object.keys(CH)) assert.ok(!/token|session/i.test(name), `channel ${name} must not hand out credentials`);
});

test("shell.openExternal is only reachable through the controller's validated path", () => {
  const files = walk(join(root, "src")).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const users = files.filter((f) => /shell\.openExternal/.test(stripComments(readFileSync(f, "utf8"))));
  assert.deepEqual(users.map((f) => f.replace(root + "/", "")), ["src/main/index.ts"]);
  const main = read("src/main/index.ts");
  assert.equal((main.match(/shell\.openExternal/g) || []).length, 1);
  assert.match(main, /openExternal: \(url\) => shell\.openExternal\(url\)/);
});

test("secrets are never logged", () => {
  for (const f of walk(join(root, "src")).filter((f) => /\.tsx?$/.test(f))) {
    assert.ok(!/console\.(log|info|debug|warn|error)\s*\(/.test(stripComments(readFileSync(f, "utf8"))), `${f.replace(root, "desktop")}: no console output in shipped code`);
  }
});

test("packaging: fuses, hardened runtime, minimal mac entitlements, signing is not hard-coded", () => {
  const eb = read("electron-builder.yml");
  assert.match(eb, /afterPack: scripts\/after-pack\.cjs/);
  assert.match(eb, /hardenedRuntime: true/);
  assert.match(eb, /notarize: true/);
  assert.match(eb, /asar: true/);
  const fuses = read("scripts/after-pack.cjs");
  for (const f of ["RunAsNode]: false", "EnableNodeOptionsEnvironmentVariable]: false", "EnableNodeCliInspectArguments]: false", "EnableEmbeddedAsarIntegrityValidation]: true", "OnlyLoadAppFromAsar]: true"]) assert.ok(fuses.includes(f), f);
  const ent = read("build/entitlements.mac.plist");
  assert.deepEqual([...ent.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]), ["com.apple.security.cs.allow-jit"]);
  assert.ok(!/(CSC_KEY_PASSWORD|APPLE_APP_SPECIFIC_PASSWORD)\s*[:=]\s*\S/.test(eb), "no credentials in the repo");
});
