#!/usr/bin/env node
/**
 * Reads the JSON printed by `eas update --json` (or `update:republish --json`) and
 * extracts the update group id and the per-platform update ids.
 *
 *   node scripts/release/parse-eas-update.mjs eas-update.json [--github-output]
 *
 * The exact shape differs a little between eas-cli versions, so this accepts an
 * array of update objects, an object with `updates`/`data`, and either `group` or
 * `groupId`. Anything else is an error: the pipeline must not guess an id.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setOutput } from "./lib.mjs";

const GROUP = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function parseEasUpdate(json) {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  let data;
  try {
    data = typeof json === "string" ? JSON.parse(json) : json;
  } catch {
    // eas-cli sometimes prints progress lines before the JSON: take the last JSON-looking block.
    const m = text.match(/(\[[\s\S]*\]|\{[\s\S]*\})\s*$/);
    if (!m) throw new Error("No JSON found in EAS output");
    data = JSON.parse(m[1]);
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.updates) ? data.updates : Array.isArray(data?.data) ? data.data : [data];
  const groups = new Set();
  const updates = [];
  for (const u of list) {
    if (!u || typeof u !== "object") continue;
    const group = u.group ?? u.groupId ?? null;
    if (group) groups.add(group);
    if (u.id || u.updateId) {
      updates.push({
        id: u.id ?? u.updateId,
        platform: u.platform ?? null,
        runtimeVersion: u.runtimeVersion ?? null,
        branch: u.branch ?? u.branchName ?? null,
      });
    }
  }
  if (groups.size !== 1) {
    throw new Error(`Expected exactly one update group in the EAS output, found ${groups.size}`);
  }
  const groupId = [...groups][0];
  if (!GROUP.test(groupId)) throw new Error(`Update group id "${groupId}" does not look like a UUID`);
  const platforms = [...new Set(updates.map((u) => u.platform).filter(Boolean))].sort();
  const runtimes = [...new Set(updates.map((u) => u.runtimeVersion).filter(Boolean))];
  return {
    groupId,
    platforms,
    runtimeVersion: runtimes.length === 1 ? runtimes[0] : null,
    updateIds: Object.fromEntries(updates.filter((u) => u.platform).map((u) => [u.platform, u.id])),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const r = parseEasUpdate(readFileSync(process.argv[2], "utf8"));
    console.log(JSON.stringify(r, null, 2));
    if (process.argv.includes("--github-output")) {
      setOutput("group_id", r.groupId);
      setOutput("platforms", r.platforms.join(","));
      setOutput("runtime_version", r.runtimeVersion ?? "");
      setOutput("update_ids", Object.entries(r.updateIds).map(([p, i]) => `${p}=${i}`).join(","));
    }
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
