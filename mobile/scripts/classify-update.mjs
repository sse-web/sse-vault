#!/usr/bin/env node
/**
 * Update classifier for SSE Vault.
 *
 * Decides whether the changes since the LAST APK (the build users have
 * installed) can ship as an over-the-air (OTA) JS update, or need a new APK.
 *
 *   node mobile/scripts/classify-update.mjs [--base <ref>] [--head <ref>] [--github-output] [--strict]
 *
 * Output (stdout, one word):  OTA | NATIVE | NO_CHANGE
 * Reasons go to stderr. With --github-output it also writes `type`, `base`,
 * `runtime_bump_needed` and `reasons` to $GITHUB_OUTPUT.
 *
 * Base defaults to the newest APK release tag (`vX.Y.Z`, never `ota-v…`).
 * With --strict the process exits 1 when native changes were made but
 * `expo.runtimeVersion` in mobile/app.json was not bumped (that would deliver
 * OTA bundles to binaries that cannot run them).
 *
 * Rules (anything unknown inside mobile/ is treated as NATIVE, the safe default):
 *   - outside mobile/             -> ignored (web app, workflows, docs ...)
 *   - CHANGELOG / *.md / scripts  -> ignored
 *   - App.tsx, index.ts, src/**   -> OTA (JS/TS/JSON)
 *   - assets/**                   -> OTA, except icon/splash/adaptive-icon/favicon (baked into the APK)
 *   - package.json                -> NATIVE only if dependencies changed (version/scripts/devDependencies ignored)
 *   - app.json                    -> NATIVE unless only `expo.version` / `expo.extra` changed
 *   - plugins/**, package-lock.json, babel/metro config, eas.json ... -> NATIVE
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
// Backwards compatible positional form: classify-update.mjs <base> <head>
const positional = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const head = opt("--head") || positional[1] || "HEAD";

function lastApkTag() {
  try {
    const tags = git("tag", "--list", "v[0-9]*", "--merged", head, "--sort=-version:refname")
      .split(/\r?\n/)
      .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
    // On a `release` event the tag being built already points at HEAD: skip it,
    // otherwise the build would be compared with itself.
    const headSha = git("rev-parse", `${head}^{commit}`).trim();
    return tags.find((t) => git("rev-list", "-n", "1", t).trim() !== headSha);
  } catch {
    return undefined;
  }
}

const base = opt("--base") || positional[0] || lastApkTag();

function out(type, reasons, extra = {}) {
  console.log(type);
  for (const r of reasons) console.error(r);
  if (flag("--github-output") && process.env.GITHUB_OUTPUT) {
    const lines = [
      `type=${type}`,
      `base=${base || ""}`,
      `runtime_bump_needed=${extra.runtimeBumpNeeded ? "true" : "false"}`,
      "reasons<<EOF",
      ...reasons,
      "EOF",
    ];
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  }
  process.exit(extra.fail ? 1 : 0);
}

if (!base) {
  out("NATIVE", ["No previous APK release tag (vX.Y.Z) found: the first build must be a full APK."]);
}

let changed;
try {
  changed = git("diff", "--name-only", `${base}...${head}`).split(/\r?\n/).filter(Boolean);
} catch (error) {
  out("NATIVE", [`Could not compare ${base}...${head}: ${error.message.split("\n")[0]}`]);
}

const show = (ref, file) => {
  try {
    return JSON.parse(git("show", `${ref}:${file}`));
  } catch {
    return null;
  }
};

const omit = (obj, keys) => {
  if (!obj) return obj;
  const copy = structuredClone(obj);
  for (const path of keys) {
    const parts = path.split(".");
    let o = copy;
    for (let i = 0; i < parts.length - 1 && o; i++) o = o[parts[i]];
    if (o) delete o[parts.at(-1)];
  }
  return copy;
};

const sameJson = (file, ignore) =>
  JSON.stringify(omit(show(base, file), ignore)) === JSON.stringify(omit(show(head, file), ignore));

/** dotted paths of every leaf that differs between base and head (after ignoring some keys) */
function changedKeys(file, ignore) {
  const flat = (o, prefix = "", out = {}) => {
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) flat(v, prefix ? `${prefix}.${k}` : k, out);
    } else out[prefix] = o;
    return out;
  };
  const a = flat(omit(show(base, file), ignore) ?? {});
  const b = flat(omit(show(head, file), ignore) ?? {});
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .map((k) => `${k}: ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);
}

const NATIVE_ASSETS = /^mobile\/assets\/(icon|adaptive-icon|splash|favicon|notification-icon)[^/]*$/;

/** returns null if the file is safe, or a reason string if it needs a new APK */
function nativeReason(file) {
  if (!file.startsWith("mobile/")) return null; // not part of the Android app
  if (/\.md$/i.test(file)) return null;
  if (file.startsWith("mobile/scripts/")) return null;
  if (file === "mobile/tsconfig.json" || file === "mobile/.gitignore") return null;

  if (file === "mobile/package.json") {
    return sameJson(file, ["version", "scripts", "devDependencies"])
      ? null
      : `package.json changed -> ${changedKeys(file, ["version", "scripts", "devDependencies"]).join("; ")}`;
  }
  if (file === "mobile/app.json") {
    return sameJson(file, ["expo.version", "expo.extra"])
      ? null
      : `app.json changed beyond version/extra -> ${changedKeys(file, ["expo.version", "expo.extra"]).join("; ")}`;
  }
  if (NATIVE_ASSETS.test(file)) return "app icon / splash is baked into the APK";
  if (file === "mobile/App.tsx" || file === "mobile/index.ts") return null;
  if (/^mobile\/src\/.*\.(ts|tsx|js|jsx|json)$/.test(file)) return null;
  if (/^mobile\/assets\/.+\.(png|jpe?g|webp|gif|svg|ttf|otf|mp3|wav)$/i.test(file)) return null;
  return "not on the OTA allowlist (native code, config or unknown file)";
}

if (changed.length === 0) out("NO_CHANGE", [`No changes since ${base}.`]);

const relevant = changed.filter((f) => f.startsWith("mobile/"));
const nativeFiles = [];
for (const f of changed) {
  const reason = nativeReason(f);
  if (reason) nativeFiles.push(` - ${f}: ${reason}`);
}

const appChanged = changed.some((f) => f.startsWith("mobile/") && !/\.md$/i.test(f) && !f.startsWith("mobile/scripts/"));
if (!appChanged && nativeFiles.length === 0) {
  out("NO_CHANGE", [`Only web/docs/CI files changed since ${base}: nothing to ship to the Android app.`]);
}

if (nativeFiles.length > 0) {
  const rtBase = show(base, "mobile/app.json")?.expo?.runtimeVersion;
  const rtHead = show(head, "mobile/app.json")?.expo?.runtimeVersion;
  const bump = rtBase !== undefined && rtBase === rtHead;
  const reasons = [`New APK required (compared with ${base}):`, ...nativeFiles];
  if (bump) {
    reasons.push(
      `! expo.runtimeVersion is still ${rtHead}. Bump it in mobile/app.json so OTA updates never reach an incompatible APK.`
    );
  }
  out("NATIVE", reasons, { runtimeBumpNeeded: bump, fail: bump && flag("--strict") });
}

out("OTA", [`Only OTA-safe changes since ${base} (${changed.length} files, ${relevant.length} in mobile/).`]);
