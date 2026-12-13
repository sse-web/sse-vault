#!/usr/bin/env node
/**
 * Release manifest: one JSON document per release that says exactly which files
 * belong to it and how to check them.
 *
 *   node scripts/release/release-manifest.mjs generate \
 *     --version 2.7.0 --tag v2.7.0 --channel production --commit <sha> --repo owner/name \
 *     [--notes-file release-notes.md] [--policy release-policy.json] [--run-url <url>] \
 *     --artifact android:apk:release-output/SSE-Vault-2.7.0.apk[:<runtimeVersion>] \
 *     --artifact ios:ipa:release-output/SSE-Vault-2.7.0.ipa[:<runtimeVersion>] \
 *     --out release-output/release-manifest.json
 *   node scripts/release/release-manifest.mjs generate-ota --version ... --channel ... --runtime 2.6.0 \
 *     --group <updateGroupId> --platforms android,ios --commit ... --repo ... --out ota-manifest.json
 *   node scripts/release/release-manifest.mjs verify   --manifest f.json --dir release-output
 *   node scripts/release/release-manifest.mjs validate --manifest f.json
 *   node scripts/release/release-manifest.mjs checksums --manifest f.json --out SHA256SUMS.txt
 *
 * Format reference: docs/PHASE6_RELEASE_AUTOMATION.md ("Release manifest").
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { SEMVER, compareSemver, fileSize, nowIso, parseArgs, sha256File, sha256Text } from "./lib.mjs";

export const SCHEMA_VERSION = 1;
export const PLATFORMS = ["android", "ios", "windows", "macos", "linux"];
export const KINDS = ["apk", "ipa", "installer", "ota-update", "checksums"];

export function loadPolicy(path) {
  if (!path) return { minSupportedVersion: {} };
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { minSupportedVersion: {} };
  }
}

function policyMin(policy, platform) {
  const v = policy?.minSupportedVersion?.[platform];
  return typeof v === "string" && v ? v : null;
}

export function releaseUrls(repo, tag) {
  return {
    notesUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    downloadBase: `https://github.com/${repo}/releases/download/${tag}`,
  };
}

/**
 * @param artifacts [{ platform, kind, path, runtimeVersion? }]
 */
export async function buildManifest({
  version,
  tag,
  channel = "production",
  commit,
  repo,
  date = nowIso(),
  notesText = null,
  runUrl = null,
  policy = { minSupportedVersion: {} },
  artifacts,
}) {
  const { notesUrl, downloadBase } = releaseUrls(repo, tag);
  const items = [];
  for (const a of artifacts) {
    const filename = basename(a.path);
    items.push({
      platform: a.platform,
      kind: a.kind,
      filename,
      sha256: await sha256File(a.path),
      sizeBytes: await fileSize(a.path),
      minSupportedVersion: policyMin(policy, a.platform),
      runtimeVersion: a.runtimeVersion ?? null,
      downloadUrl: `${downloadBase}/${encodeURIComponent(filename)}`,
    });
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    product: "sse-vault",
    release: {
      version,
      tag,
      date,
      channel,
      commit,
      type: "native",
      notes: { url: notesUrl, sha256: notesText ? sha256Text(notesText) : null },
      runUrl,
    },
    artifacts: items,
  };
}

/** OTA updates have no downloadable file; they are identified by their EAS update group. */
export function buildOtaManifest({
  version,
  channel,
  runtimeVersion,
  groupId,
  updateIds = {},
  platforms,
  commit,
  repo,
  tag,
  date = nowIso(),
  policy = { minSupportedVersion: {} },
  runUrl = null,
}) {
  const { notesUrl } = releaseUrls(repo, tag);
  return {
    schemaVersion: SCHEMA_VERSION,
    product: "sse-vault",
    release: { version, tag, date, channel, commit, type: "ota", notes: { url: notesUrl, sha256: null }, runUrl },
    artifacts: platforms.map((platform) => ({
      platform,
      kind: "ota-update",
      filename: null,
      sha256: null,
      sizeBytes: null,
      // An OTA bundle is only delivered to binaries built with this runtime version.
      minSupportedVersion: policyMin(policy, platform) ?? runtimeVersion,
      runtimeVersion,
      updateGroupId: groupId,
      updateId: updateIds[platform] ?? null,
      downloadUrl: null,
    })),
  };
}

export function validateManifest(m) {
  const errors = [];
  const err = (s) => errors.push(s);
  if (!m || typeof m !== "object") return ["manifest is not an object"];
  if (m.schemaVersion !== SCHEMA_VERSION) err(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (m.product !== "sse-vault") err('product must be "sse-vault"');
  const r = m.release;
  if (!r || typeof r !== "object") {
    err("release is missing");
  } else {
    if (!SEMVER.test(r.version ?? "")) err("release.version must be x.y.z");
    if (typeof r.tag !== "string" || !r.tag) err("release.tag is required");
    if (!r.date || Number.isNaN(Date.parse(r.date))) err("release.date must be an ISO date");
    if (typeof r.channel !== "string" || !r.channel) err("release.channel is required");
    if (typeof r.commit !== "string" || !/^[0-9a-f]{7,40}$/i.test(r.commit)) err("release.commit must be a git sha");
    if (!r.notes || typeof r.notes.url !== "string" || !r.notes.url.startsWith("https://")) {
      err("release.notes.url must be an https URL");
    }
    if (!["native", "ota"].includes(r.type)) err('release.type must be "native" or "ota"');
  }
  if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) {
    err("artifacts must be a non-empty array");
    return errors;
  }
  const seen = new Set();
  m.artifacts.forEach((a, i) => {
    const at = `artifacts[${i}]`;
    if (!PLATFORMS.includes(a.platform)) err(`${at}.platform is invalid`);
    if (!KINDS.includes(a.kind)) err(`${at}.kind is invalid`);
    // Several files of one kind per platform are normal (arm64 + x64 installers), so the file name is part of the key.
    const key = `${a.platform}/${a.kind}/${a.filename ?? a.updateGroupId ?? ""}`;
    if (seen.has(key)) err(`${at} duplicates ${key}`);
    seen.add(key);
    if (a.kind === "ota-update") {
      if (!a.updateGroupId) err(`${at}.updateGroupId is required for OTA`);
      if (!a.runtimeVersion) err(`${at}.runtimeVersion is required for OTA`);
    } else {
      if (!a.filename || a.filename.includes("/") || a.filename.includes("\\")) err(`${at}.filename must be a bare file name`);
      if (typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) err(`${at}.sha256 must be 64 hex chars`);
      if (!Number.isInteger(a.sizeBytes) || a.sizeBytes <= 0) err(`${at}.sizeBytes must be a positive integer`);
    }
    if (a.minSupportedVersion != null) {
      if (!SEMVER.test(a.minSupportedVersion)) err(`${at}.minSupportedVersion must be x.y.z or null`);
      else if (r && SEMVER.test(r.version ?? "") && compareSemver(a.minSupportedVersion, r.version) > 0) {
        err(`${at}.minSupportedVersion is newer than the release itself`);
      }
    }
  });
  return errors;
}

/** Recompute every checksum and size against the files in `dir`. */
export async function verifyManifestFiles(m, dir) {
  const errors = [];
  for (const a of m.artifacts) {
    if (a.kind === "ota-update") continue;
    const path = `${dir}/${a.filename}`;
    try {
      const size = await fileSize(path);
      if (size !== a.sizeBytes) errors.push(`${a.filename}: size ${size} != manifest ${a.sizeBytes}`);
      const sum = await sha256File(path);
      if (sum !== a.sha256) errors.push(`${a.filename}: sha256 mismatch`);
    } catch {
      errors.push(`${a.filename}: file not found in ${dir}`);
    }
  }
  return errors;
}

export function checksumsText(m) {
  return (
    m.artifacts
      .filter((a) => a.sha256 && a.filename)
      .map((a) => `${a.sha256}  ${a.filename}`)
      .join("\n") + "\n"
  );
}

/* ------------------------------------ CLI ------------------------------------ */
async function main() {
  const args = parseArgs(process.argv.slice(2), { multi: ["artifact"] });
  const cmd = args._[0];
  const read = () => JSON.parse(readFileSync(args.manifest, "utf8"));

  if (cmd === "generate") {
    const artifacts = (args.artifact || []).map((spec) => {
      const [platform, kind, path, runtimeVersion] = spec.split(":");
      return { platform, kind, path, runtimeVersion };
    });
    let notesText = null;
    if (args["notes-file"]) {
      try {
        notesText = readFileSync(args["notes-file"], "utf8");
      } catch {
        notesText = null;
      }
    }
    const manifest = await buildManifest({
      version: args.version,
      tag: args.tag || `v${args.version}`,
      channel: args.channel || "production",
      commit: args.commit,
      repo: args.repo,
      notesText,
      runUrl: args["run-url"] || null,
      policy: loadPolicy(args.policy),
      artifacts,
    });
    const errors = validateManifest(manifest);
    if (errors.length) {
      console.error("Generated manifest is invalid:\n- " + errors.join("\n- "));
      process.exit(1);
    }
    writeFileSync(args.out, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`Wrote ${args.out} (${manifest.artifacts.length} artifact(s)).`);
  } else if (cmd === "generate-ota") {
    const platforms = String(args.platforms || "android").split(",").map((s) => s.trim()).filter(Boolean);
    const updateIds = Object.fromEntries(
      String(args["update-ids"] || "").split(",").filter(Boolean).map((p) => p.split("="))
    );
    const manifest = buildOtaManifest({
      version: args.version,
      channel: args.channel || "production",
      runtimeVersion: args.runtime,
      groupId: args.group,
      updateIds,
      platforms,
      commit: args.commit,
      repo: args.repo,
      tag: args.tag || `ota-v${args.version}`,
      policy: loadPolicy(args.policy),
      runUrl: args["run-url"] || null,
    });
    const errors = validateManifest(manifest);
    if (errors.length) {
      console.error("Generated OTA manifest is invalid:\n- " + errors.join("\n- "));
      process.exit(1);
    }
    writeFileSync(args.out, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`Wrote ${args.out}.`);
  } else if (cmd === "validate" || cmd === "verify") {
    const m = read();
    const errors = validateManifest(m);
    if (cmd === "verify" && !errors.length) errors.push(...(await verifyManifestFiles(m, args.dir)));
    if (errors.length) {
      console.error(`Manifest check FAILED:\n- ${errors.join("\n- ")}`);
      process.exit(1);
    }
    console.log(cmd === "verify" ? "Manifest valid and every checksum matches." : "Manifest valid.");
  } else if (cmd === "checksums") {
    writeFileSync(args.out, checksumsText(read()));
    console.log(`Wrote ${args.out}.`);
  } else {
    console.error("Usage: release-manifest.mjs generate|generate-ota|validate|verify|checksums ...");
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
