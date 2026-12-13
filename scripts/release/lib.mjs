/**
 * Shared helpers for the release scripts. Zero dependencies (Node 20+).
 * Everything here is pure or takes its I/O as an argument so it can be unit tested.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { appendFileSync } from "node:fs";

export const SEMVER = /^\d+\.\d+\.\d+$/;

export function parseArgs(argv, { multi = [], bool = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    if (bool.includes(key)) {
      out[key] = true;
    } else if (multi.includes(key)) {
      (out[key] ||= []).push(argv[++i]);
    } else {
      out[key] = argv[++i];
    }
  }
  return out;
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")));
  });
}

export const sha256Text = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export async function fileSize(path) {
  return (await stat(path)).size;
}

/** -1 / 0 / 1 for x.y.z strings. Non-semver input throws (callers validate first). */
export function compareSemver(a, b) {
  if (!SEMVER.test(a) || !SEMVER.test(b)) throw new Error(`Not a semantic version: ${a} / ${b}`);
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * Remove anything that looks like a credential from text that is about to be
 * logged or sent to a webhook. `secretValues` are exact values (for example the
 * webhook URL itself) that must never appear.
 */
const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /https:\/\/(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services)\/[^\s"')]+/g,
  /\b(?:Bearer|token)\s+[A-Za-z0-9._~+/-]{24,}=*/gi,
];

export function redact(text, secretValues = []) {
  let out = String(text ?? "");
  for (const v of secretValues) {
    if (v && v.length >= 6) out = out.split(v).join("[redacted]");
  }
  for (const re of TOKEN_PATTERNS) out = out.replace(re, "[redacted]");
  return out;
}

export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const v = String(value ?? "");
  if (!file) return;
  if (v.includes("\n")) {
    appendFileSync(file, `${name}<<__EOF__\n${v}\n__EOF__\n`);
  } else {
    appendFileSync(file, `${name}=${v}\n`);
  }
}

export function appendSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, markdown + "\n");
}

export const nowIso = () => new Date().toISOString();
