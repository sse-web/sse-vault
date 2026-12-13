#!/usr/bin/env node
/**
 * OTA version tracking and rollback planning.
 *
 * State is one small JSON file per channel (kept as an asset on the GitHub
 * release tagged `ota-state`). It records every OTA update group this pipeline
 * published, whether it was verified, and which group is currently served, so a
 * rollback can pick "the last version that was verified good".
 *
 *   node scripts/release/ota-state.mjs record  --state s.json --channel production --group G --version 2.7.1 --runtime 2.6.0 --commit SHA [--platforms android,ios]
 *   node scripts/release/ota-state.mjs mark    --state s.json --group G --status verified|failed [--note "..."]
 *   node scripts/release/ota-state.mjs plan    --state s.json --runtime 2.6.0 [--group G]      (prints JSON plan, exit 1 when none)
 *   node scripts/release/ota-state.mjs applied --state s.json --from G1 --to G2 --republished G3 [--mode previous-good]
 *
 * Limits (also in the docs): this only knows about updates published by THIS
 * workflow. It cannot see devices, so "failed" means "failed OUR verification",
 * not "crashed on a user's phone".
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { nowIso, parseArgs } from "./lib.mjs";

export const STATUSES = ["published", "verified", "failed", "rolled_back"];
const MAX_HISTORY = 30;

export function emptyState(channel) {
  return { schemaVersion: 1, channel, servingGroupId: null, history: [] };
}

export function loadState(path, channel) {
  if (!existsSync(path)) return emptyState(channel);
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (!s || s.schemaVersion !== 1 || !Array.isArray(s.history)) throw new Error("Unrecognised OTA state file");
  if (channel && s.channel !== channel) throw new Error(`State file is for channel "${s.channel}", not "${channel}"`);
  return s;
}

export function recordPublish(state, e) {
  if (!e.groupId) throw new Error("groupId is required");
  const entry = {
    groupId: e.groupId,
    version: e.version,
    runtimeVersion: e.runtimeVersion,
    commit: e.commit ?? null,
    platforms: e.platforms ?? [],
    publishedAt: e.publishedAt ?? nowIso(),
    status: "published",
    note: e.note ?? null,
  };
  const history = [entry, ...state.history.filter((h) => h.groupId !== e.groupId)].slice(0, MAX_HISTORY);
  return { ...state, servingGroupId: e.groupId, history };
}

export function markStatus(state, groupId, status, note = null) {
  if (!STATUSES.includes(status)) throw new Error(`Invalid status ${status}`);
  if (!state.history.some((h) => h.groupId === groupId)) throw new Error(`Unknown update group ${groupId}`);
  return {
    ...state,
    history: state.history.map((h) =>
      h.groupId === groupId ? { ...h, status, note: note ?? h.note, statusAt: nowIso() } : h
    ),
  };
}

/** Newest VERIFIED update for this runtime that is not the one being served (or excluded). */
export function lastKnownGood(state, { runtimeVersion, excludeGroupId = null }) {
  return (
    state.history.find(
      (h) =>
        h.status === "verified" &&
        h.runtimeVersion === runtimeVersion &&
        h.groupId !== excludeGroupId &&
        h.groupId !== state.servingGroupId
    ) ?? null
  );
}

export function planRollback(state, { runtimeVersion, groupId = null }) {
  const current = state.history.find((h) => h.groupId === state.servingGroupId) ?? null;
  if (groupId) {
    const target = state.history.find((h) => h.groupId === groupId) ?? null;
    if (!target) {
      return { ok: false, reason: `Group ${groupId} is not in the recorded history. Use only groups this pipeline published.`, current };
    }
    if (target.runtimeVersion !== runtimeVersion) {
      return { ok: false, reason: `Group ${groupId} targets runtime ${target.runtimeVersion}, not ${runtimeVersion}. Binaries on a different runtime cannot run it.`, current };
    }
    if (target.status === "failed") {
      return { ok: false, reason: `Group ${groupId} is recorded as FAILED; refusing to roll back to it.`, current };
    }
    if (target.groupId === state.servingGroupId) {
      return { ok: false, reason: `Group ${groupId} is already the one being served.`, current };
    }
    return { ok: true, target, current, warning: target.status !== "verified" ? "Target was never verified." : null };
  }
  const target = lastKnownGood(state, { runtimeVersion });
  if (!target) {
    return { ok: false, reason: `No verified earlier update exists for runtime ${runtimeVersion}. Roll back to the embedded bundle instead.`, current };
  }
  return { ok: true, target, current, warning: null };
}

export function applyRollback(state, { fromGroupId, toGroupId, republishedGroupId, mode = "previous-good", at = nowIso() }) {
  let next = state;
  if (fromGroupId && state.history.some((h) => h.groupId === fromGroupId)) {
    next = markStatus(next, fromGroupId, "rolled_back", `Rolled back (${mode})`);
  }
  if (republishedGroupId) {
    const src = state.history.find((h) => h.groupId === toGroupId);
    next = recordPublish(next, {
      groupId: republishedGroupId,
      version: src?.version ?? "unknown",
      runtimeVersion: src?.runtimeVersion ?? "unknown",
      commit: src?.commit ?? null,
      platforms: src?.platforms ?? [],
      publishedAt: at,
      note: `Republish of ${toGroupId} (rollback)`,
    });
  }
  return next;
}

/** Shell-free argument list for the EAS CLI (kept in one place so it can be reviewed and tested). */
export function easRepublishArgs({ groupId, message }) {
  return ["update:republish", "--group", groupId, "--message", message, "--non-interactive", "--json"];
}
export function easEmbeddedArgs({ channel, runtimeVersion, message }) {
  return ["update:roll-back-to-embedded", "--channel", channel, "--runtime-version", runtimeVersion, "--message", message, "--non-interactive", "--json"];
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  const state = cmd === "eas-args" ? null : loadState(a.state, a.channel);
  const save = (s) => writeFileSync(a.state, JSON.stringify(s, null, 2) + "\n");

  if (cmd === "init") {
    save(state.history.length || state.channel === a.channel ? state : emptyState(a.channel));
  } else if (cmd === "record") {
    const s = state.channel ? state : emptyState(a.channel);
    s.channel = s.channel || a.channel;
    save(recordPublish(s, {
      groupId: a.group, version: a.version, runtimeVersion: a.runtime, commit: a.commit,
      platforms: String(a.platforms || "").split(",").filter(Boolean),
    }));
  } else if (cmd === "mark") {
    save(markStatus(state, a.group, a.status, a.note));
  } else if (cmd === "plan") {
    const plan = planRollback(state, { runtimeVersion: a.runtime, groupId: a.group || null });
    console.log(JSON.stringify(plan, null, 2));
    process.exit(plan.ok ? 0 : 1);
  } else if (cmd === "eas-args") {
    // Prints the EAS CLI argument list for a rollback (NUL separated with --nul, for `mapfile -d ''`).
    const message = String(a.message || "SSE Vault OTA rollback").slice(0, 200);
    const args =
      a.mode === "embedded"
        ? easEmbeddedArgs({ channel: a.channel, runtimeVersion: a.runtime, message })
        : easRepublishArgs({ groupId: a.group, message });
    process.stdout.write(a.nul ? args.join("\0") + "\0" : JSON.stringify(args) + "\n");
  } else if (cmd === "applied") {
    save(applyRollback(state, { fromGroupId: a.from, toGroupId: a.to, republishedGroupId: a.republished, mode: a.mode }));
  } else {
    console.error("Usage: ota-state.mjs init|record|mark|plan|applied ...");
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
