#!/usr/bin/env node
/**
 * Repository lint that needs no dependencies. It exists because the project has no
 * ESLint configuration (`next lint` has nothing to run). It checks the things that
 * have actually broken builds or leaked secrets:
 *
 *  1. Next.js route files export only names Next.js accepts (an extra export fails `next build`).
 *  2. Key JSON files parse.
 *  3. No credential-looking strings and no signing key files are committed.
 *
 *   node scripts/release/lint-repo.mjs [--root .]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib.mjs";

export const ALLOWED_ROUTE_EXPORTS = new Set([
  "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
  "runtime", "dynamic", "dynamicParams", "revalidate", "fetchCache", "preferredRegion", "maxDuration", "generateStaticParams",
]);

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "release", "release-output", "Pods", "out", ".gradle", "build"]);
// The public debug keystore that React Native templates ship is not a secret.
const ALLOWED_KEY_FILES = new Set(["debug.keystore"]);
const KEY_FILE = /\.(jks|keystore|p12|pfx|pem|key|mobileprovision|p8|cer)$/i;
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|ya?ml|md|txt|sh|py|gradle|properties|plist|xml|env|example)$/i;

const SECRET_PATTERNS = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{30,}\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["webhook URL", /https:\/\/(?:discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]{20,}|hooks\.slack\.com\/services\/T[\w]+\/B[\w]+\/[\w]+)/],
  ["hard-coded signing password", /(?:KEYSTORE|STORE|KEY)_PASSWORD\s*[:=]\s*['"]?(?!\$|\{|<|your|changeme|replace|example)[A-Za-z0-9!@#$%^&*]{6,}/i],
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else yield p;
  }
}

export function routeExports(source) {
  const names = [];
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z0-9_$]+)/gm)) names.push(m[1]);
  for (const m of source.matchAll(/^export\s*\{([^}]+)\}/gm)) {
    for (const part of m[1].split(",")) {
      const n = part.trim().split(/\s+as\s+/).pop();
      if (n) names.push(n);
    }
  }
  return names;
}

export function lintRepo(root) {
  const errors = [];
  for (const file of walk(root)) {
    const rel = relative(root, file).split(sep).join("/");
    if (KEY_FILE.test(file) && !ALLOWED_KEY_FILES.has(file.split(sep).pop())) {
      errors.push(`${rel}: signing/credential file must not be committed (use repository secrets)`);
      continue;
    }
    if (/\/app\/.*\/route\.ts$/.test(`/${rel}`) && rel.startsWith("src/")) {
      const bad = routeExports(readFileSync(file, "utf8")).filter((n) => !ALLOWED_ROUTE_EXPORTS.has(n));
      if (bad.length) errors.push(`${rel}: Next.js route files may not export ${bad.join(", ")} (move it to src/lib/)`);
    }
    if (TEXT_EXT.test(file) && statSync(file).size < 2_000_000) {
      if (/^(scripts\/release\/(lint-repo|lib)\.mjs|tests\/phase6-)/.test(rel)) continue; // define the patterns themselves
      const text = readFileSync(file, "utf8");
      for (const [label, re] of SECRET_PATTERNS) {
        if (re.test(text)) errors.push(`${rel}: looks like it contains a ${label}`);
      }
    }
  }
  for (const j of ["package.json", "mobile/app.json", "mobile/eas.json", "mobile/package.json", "vercel.json", "release-policy.json"]) {
    try {
      JSON.parse(readFileSync(join(root, j), "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") errors.push(`${j}: invalid JSON (${e.message.split("\n")[0]})`);
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const errors = lintRepo(a.root || ".");
  if (errors.length) {
    for (const e of errors) console.error(`::error::${e}`);
    process.exit(1);
  }
  console.log("Repository lint passed.");
}
