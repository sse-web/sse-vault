#!/usr/bin/env node
/**
 * SSE Vault changelog tool. CHANGELOG.md is the single source of truth.
 *
 *   node scripts/changelog.mjs latest                 -> prints the newest version
 *   node scripts/changelog.mjs notes <version> [file] -> release notes (Markdown) for a version
 *   node scripts/changelog.mjs generate               -> writes the in-app "What's new" data files
 *   node scripts/changelog.mjs check [--mobile]       -> validates format, ordering and generated files
 *
 * Zero dependencies (Node 18+).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHANGELOG = join(ROOT, "CHANGELOG.md");
const TARGETS = [
  join(ROOT, "mobile/src/changelog.generated.ts"),
  join(ROOT, "src/lib/changelog.generated.ts"),
];
const KEEP = 20;
const HEADING = /^## \[(\d+\.\d+\.\d+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/;

export function parseChangelog(text) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  let cur = null;
  let section = null;
  for (const line of lines) {
    const m = HEADING.exec(line);
    if (m) {
      cur = { version: m[1], date: m[2] || null, summary: [], sections: [], raw: [] };
      entries.push(cur);
      section = null;
      continue;
    }
    if (/^## /.test(line)) {
      // e.g. "## [2.3.0] and earlier": ends the last real entry
      cur = null;
      section = null;
      continue;
    }
    if (!cur) continue;
    cur.raw.push(line);
    const h = /^###\s+(.+?)\s*$/.exec(line);
    if (h) {
      section = { title: h[1], items: [] };
      cur.sections.push(section);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(line);
    if (b && section) {
      section.items.push(b[1].trim());
    } else if (b) {
      cur.sections.push((section = { title: "Changes", items: [b[1].trim()] }));
    } else if (/^\s{2,}\S/.test(line) && section && section.items.length) {
      section.items[section.items.length - 1] += " " + line.trim(); // wrapped bullet
    } else if (line.trim() && !section) {
      cur.summary.push(line.trim());
    }
  }
  return entries.map((e) => ({
    version: e.version,
    date: e.date,
    summary: e.summary.join(" "),
    sections: e.sections.filter((s) => s.items.length),
    body: e.raw.join("\n").trim(),
  }));
}

const cmp = (a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

function render(entries) {
  const slim = entries.slice(0, KEEP).map(({ body, ...rest }) => rest);
  return `// AUTO-GENERATED from CHANGELOG.md by scripts/changelog.mjs. Do not edit by hand.
// Run: node scripts/changelog.mjs generate

export interface ChangelogSection {
  title: string;
  items: string[];
}

export interface ChangelogEntry {
  version: string;
  date: string | null;
  summary: string;
  sections: ChangelogSection[];
}

export const LATEST_VERSION = ${JSON.stringify(slim[0]?.version ?? "0.0.0")};

export const CHANGELOG: ChangelogEntry[] = ${JSON.stringify(slim, null, 2)};
`;
}

function load() {
  return parseChangelog(readFileSync(CHANGELOG, "utf8"));
}

function fail(msg) {
  console.error(`changelog: ${msg}`);
  process.exit(1);
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "latest") {
  const e = load();
  if (!e.length) fail("no versions found in CHANGELOG.md");
  console.log(e[0].version);
} else if (cmd === "notes") {
  const version = (args[0] || "").replace(/^v/, "");
  const entry = load().find((e) => e.version === version);
  if (!entry) fail(`CHANGELOG.md has no section for version ${version}`);
  const out = entry.body + "\n";
  if (args[1]) writeFileSync(args[1], out);
  else process.stdout.write(out);
} else if (cmd === "generate") {
  const entries = load();
  if (!entries.length) fail("no versions found in CHANGELOG.md");
  const content = render(entries);
  for (const t of TARGETS) writeFileSync(t, content);
  console.log(`Generated ${TARGETS.length} files (latest ${entries[0].version}).`);
} else if (cmd === "check") {
  const entries = load();
  if (!entries.length) fail("no versions found in CHANGELOG.md");
  for (let i = 1; i < entries.length; i++) {
    if (cmp(entries[i - 1].version, entries[i].version) <= 0)
      fail(`versions must be newest-first: ${entries[i - 1].version} then ${entries[i].version}`);
  }
  if (!entries[0].sections.length) fail(`${entries[0].version} has no bullet points`);
  const content = render(entries);
  for (const t of TARGETS) {
    if (!existsSync(t) || readFileSync(t, "utf8") !== content)
      fail(`${t.replace(ROOT + "/", "")} is out of date. Run: node scripts/changelog.mjs generate`);
  }
  if (args.includes("--mobile")) {
    const app = JSON.parse(readFileSync(join(ROOT, "mobile/app.json"), "utf8")).expo;
    if (app.version !== entries[0].version)
      fail(`mobile/app.json version (${app.version}) must equal the newest CHANGELOG version (${entries[0].version})`);
  }
  console.log(`OK: ${entries.length} versions, latest ${entries[0].version}.`);
} else {
  console.error("usage: changelog.mjs <latest|notes <version> [file]|generate|check [--mobile]>");
  process.exit(2);
}
