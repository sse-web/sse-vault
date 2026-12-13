#!/usr/bin/env node
/**
 * Deployment verification. A run is only "VERIFIED" when every REQUIRED check
 * passed; anything else exits non-zero and says which check failed and why.
 *
 *   --profile web      live web deployment + key API endpoints
 *   --profile ota      an OTA update group is published and (optionally) served
 *   --profile release  GitHub release assets exist and match the release manifest
 *
 * Examples
 *   node scripts/release/verify-deployment.mjs --profile web --base-url https://app.example --expect-commit abc1234
 *   node scripts/release/verify-deployment.mjs --profile ota --publish-json eas-update.json --runtime 2.6.0 \
 *        --platforms android,ios --ota-project <uuid> --channel production --probe warn
 *   node scripts/release/verify-deployment.mjs --profile release --repo owner/name --tag v2.7.0 --manifest release-manifest.json
 *
 * The checks never send credentials to the web app; GITHUB_TOKEN (if present) is only sent to api.github.com.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appendSummary, parseArgs } from "./lib.mjs";
import { parseEasUpdate } from "./parse-eas-update.mjs";

/* ------------------------------- http helper ------------------------------- */
export async function http(fetchImpl, url, init = {}, timeoutMs = 20_000) {
  const res = await fetchImpl(url, { redirect: "follow", ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = init.noBody ? "" : await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}
const header = (r, name) => (r.headers?.get?.(name) ?? "").toLowerCase();

/* -------------------------------- runner ---------------------------------- */
export async function runChecks(checks, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 0, delayMs = 0 } = {}) {
  const results = [];
  for (const c of checks) {
    const attempts = (c.retry ?? true) ? retries + 1 : 1;
    let last = { status: "fail", detail: "not run" };
    const started = Date.now();
    for (let i = 0; i < attempts; i++) {
      try {
        last = await c.run();
      } catch (e) {
        last = { status: "fail", detail: `${e.name === "TimeoutError" ? "timed out" : e.message}` };
      }
      if (last.status !== "fail") break;
      if (i < attempts - 1) await sleep(delayMs);
    }
    let status = last.status;
    if (status === "fail" && c.required === false) status = "warn";
    results.push({ id: c.id, name: c.name, required: c.required !== false, status, detail: last.detail ?? "", ms: Date.now() - started });
  }
  const failed = results.filter((r) => r.status === "fail");
  return { ok: failed.length === 0, results, failed };
}

const pass = (detail = "") => ({ status: "pass", detail });
const fail = (detail) => ({ status: "fail", detail });

/* ------------------------------ web profile ------------------------------- */
export const PROTECTED_PATHS = ["/api/vault", "/api/vault/devices", "/api/vault/security-overview", "/api/vault/notifications", "/api/vault/shares"];
const SAMPLE_SHARE_ID = "AAAAAAAAAAAAAAAAAAAAAA";

export function webChecks({ baseUrl, expectCommit = null, expectApkVersion = null, fetchImpl = fetch }) {
  const base = baseUrl.replace(/\/+$/, "");
  const get = (path, init) => http(fetchImpl, base + path, init);
  const checks = [];

  checks.push({
    id: "https",
    name: "Served over HTTPS",
    retry: false,
    run: async () =>
      base.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)/.test(base) ? pass(base) : fail(`${base} is not https`),
  });

  checks.push({
    id: "health",
    name: "/api/health reports a healthy, fully configured deployment",
    run: async () => {
      const r = await get("/api/health");
      if (r.status !== 200) return fail(`HTTP ${r.status}${r.json?.dbError ? ` (database: ${r.json.dbError})` : ""}`);
      if (!r.json || r.json.ok !== true) return fail("health response is not ok:true");
      if (r.json.database !== "connected") return fail(`database is "${r.json.database}"`);
      const cfg = r.json.config ?? {};
      const missing = ["hasSessionSecret", "hasVaultEncryptionSecret", "hasMongoUri", "hasSseClientId", "hasSseClientSecret", "hasAppUrl"].filter((k) => cfg[k] !== true);
      if (missing.length) return fail(`missing configuration: ${missing.join(", ")}`);
      if (!header(r, "cache-control").includes("no-store")) return fail("health is cacheable (no-store missing)");
      return pass("database connected, configuration complete");
    },
  });

  if (expectCommit) {
    checks.push({
      id: "commit",
      name: `Deployed commit is ${expectCommit.slice(0, 7)}`,
      run: async () => {
        const r = await get("/api/health");
        const got = r.json?.deployment?.commit;
        if (!got) return fail("deployment does not report its commit (is this the build that includes /api/health deployment.commit?)");
        return expectCommit.toLowerCase().startsWith(String(got).toLowerCase()) || String(got).toLowerCase().startsWith(expectCommit.toLowerCase())
          ? pass(got)
          : fail(`serving ${got}, expected ${expectCommit.slice(0, 7)}`);
      },
    });
  }

  checks.push({
    id: "sign-in-page",
    name: "Sign-in page renders",
    run: async () => {
      const r = await get("/sign-in");
      return r.status === 200 && header(r, "content-type").includes("text/html") ? pass() : fail(`HTTP ${r.status}`);
    },
  });

  checks.push({
    id: "endpoints",
    name: "API registry (/api/endpoints) responds",
    run: async () => {
      const r = await get("/api/endpoints");
      return r.status === 200 && r.json ? pass() : fail(`HTTP ${r.status}`);
    },
  });

  checks.push({
    id: "session-probe",
    name: "/api/me answers an anonymous caller as signed out",
    run: async () => {
      const r = await get("/api/me");
      return r.status === 200 && r.json?.authenticated === false ? pass() : fail(`HTTP ${r.status}, authenticated=${r.json?.authenticated}`);
    },
  });

  checks.push({
    id: "auth-required",
    name: "Vault APIs refuse anonymous callers",
    retry: false,
    run: async () => {
      const bad = [];
      for (const p of PROTECTED_PATHS) {
        const r = await get(p);
        if (r.status !== 401) bad.push(`${p} -> ${r.status}`);
      }
      return bad.length ? fail(`expected 401: ${bad.join("; ")}`) : pass(`${PROTECTED_PATHS.length} endpoints return 401`);
    },
  });

  checks.push({
    id: "share-hardening",
    name: "Share links: unknown id is a generic 404 with no-referrer/noindex headers",
    run: async () => {
      const api = await get(`/api/s/${SAMPLE_SHARE_ID}`);
      const acc = await get(`/api/s/${SAMPLE_SHARE_ID}/access`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (api.status !== 404) return fail(`GET /api/s/<id> -> ${api.status}`);
      if (acc.status !== 404) return fail(`POST /api/s/<id>/access -> ${acc.status}`);
      const page = await get(`/s/${SAMPLE_SHARE_ID}`);
      if (!header(page, "referrer-policy").includes("no-referrer")) return fail("/s/<id> is missing Referrer-Policy: no-referrer");
      if (!header(page, "x-robots-tag").includes("noindex")) return fail("/s/<id> is missing X-Robots-Tag: noindex");
      return pass();
    },
  });

  checks.push({
    id: "apk-latest",
    name: "/api/apk/latest responds",
    // Informational: the endpoint reads GitHub's "latest release", which is cached and rate limited,
    // so a lagging answer is reported as a warning rather than failing a release that is already verified.
    required: false,
    run: async () => {
      const r = await get("/api/apk/latest");
      if (r.status !== 200 || !r.json || !("release" in r.json)) return fail(`HTTP ${r.status}`);
      if (expectApkVersion) {
        const v = r.json.release?.version;
        return v === expectApkVersion ? pass(`serving ${v}`) : fail(`updater reports ${v ?? "none"}, expected ${expectApkVersion}`);
      }
      return pass();
    },
  });

  checks.push({
    id: "desktop-latest",
    name: "/api/desktop/latest responds",
    required: false,
    run: async () => {
      const r = await get("/api/desktop/latest");
      return r.status === 200 && r.json && "release" in r.json ? pass() : fail(`HTTP ${r.status}`);
    },
  });

  return checks;
}

/* ------------------------------ OTA profile ------------------------------- */
export function otaChecks({
  publishText,
  viewText = null,
  runtimeVersion,
  platforms,
  projectId = null,
  channel = "production",
  expectUpdateIds = {},
  probe = "warn", // required | warn | off
  fetchImpl = fetch,
}) {
  const checks = [];
  let parsed = null;

  checks.push({
    id: "ota-published",
    name: "EAS reported a published update group for every platform",
    retry: false,
    run: async () => {
      parsed = parseEasUpdate(publishText);
      const missing = platforms.filter((p) => !parsed.platforms.includes(p));
      if (missing.length) return fail(`no update for: ${missing.join(", ")} (published: ${parsed.platforms.join(", ") || "none"})`);
      if (runtimeVersion && parsed.runtimeVersion && parsed.runtimeVersion !== runtimeVersion) {
        return fail(`published for runtime ${parsed.runtimeVersion}, expected ${runtimeVersion}`);
      }
      return pass(`group ${parsed.groupId}`);
    },
  });

  if (viewText) {
    checks.push({
      id: "ota-group-exists",
      name: "EAS can look the update group up",
      run: async () => (parsed && viewText.includes(parsed.groupId) ? pass() : fail("`eas update:view` output does not contain the group id")),
    });
  }

  if (probe !== "off" && projectId) {
    for (const platform of platforms) {
      checks.push({
        id: `ota-served-${platform}`,
        name: `Channel "${channel}" serves an update to ${platform} (runtime ${runtimeVersion})`,
        required: probe === "required",
        run: async () => {
          const r = await http(fetchImpl, `https://u.expo.dev/${projectId}`, {
            headers: {
              accept: "multipart/mixed,application/expo+json,application/json",
              "expo-protocol-version": "1",
              "expo-platform": platform,
              "expo-runtime-version": runtimeVersion,
              "expo-channel-name": channel,
            },
          });
          if (r.status === 204 || r.status === 404) return fail(`no update is being served (HTTP ${r.status})`);
          if (r.status !== 200) return fail(`HTTP ${r.status}`);
          const m = r.text.match(/"id"\s*:\s*"([0-9a-fA-F-]{36})"/);
          if (!m) return fail("response contained no update id (unexpected format)");
          const want = expectUpdateIds[platform];
          if (want && want !== m[1]) return fail(`channel serves ${m[1]}, not the update just published (${want})`);
          return pass(`serving ${m[1]}`);
        },
      });
    }
  }
  return checks;
}

/* ----------------------------- release profile ---------------------------- */
function sha256Stream(res) {
  return (async () => {
    const h = createHash("sha256");
    let bytes = 0;
    for await (const chunk of res.body) {
      h.update(chunk);
      bytes += chunk.length;
    }
    return { sha: h.digest("hex"), bytes };
  })();
}

export function releaseChecks({ repo, tag, manifest, token = "", fetchImpl = fetch, skipHash = false, expectPrerelease = false }) {
  const gh = (path) =>
    http(fetchImpl, `https://api.github.com/repos/${repo}${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "sse-vault-release-verify", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
  const expectFiles = manifest.artifacts.filter((a) => a.filename);
  const extraNames = ["release-manifest.json", "SHA256SUMS.txt"];
  let release = null;
  const checks = [];

  checks.push({
    id: "release-published",
    name: `GitHub release ${tag} exists and is published`,
    run: async () => {
      const r = await gh(`/releases/tags/${encodeURIComponent(tag)}`);
      if (r.status !== 200) return fail(`HTTP ${r.status}`);
      release = r.json;
      if (release.draft) return fail("release is still a draft");
      if (Boolean(release.prerelease) !== expectPrerelease) return fail(`prerelease=${release.prerelease}, expected ${expectPrerelease}`);
      return pass(release.html_url);
    },
  });

  checks.push({
    id: "release-assets",
    name: "Release has every artifact in the manifest, the manifest and the checksums",
    run: async () => {
      if (!release) return fail("release was not loaded");
      const byName = new Map((release.assets ?? []).map((a) => [a.name, a]));
      const problems = [];
      for (const f of [...expectFiles.map((a) => a.filename), ...extraNames]) {
        if (!byName.has(f)) problems.push(`${f} missing`);
      }
      for (const a of expectFiles) {
        const asset = byName.get(a.filename);
        if (asset && asset.size !== a.sizeBytes) problems.push(`${a.filename}: ${asset.size} bytes on GitHub, manifest says ${a.sizeBytes}`);
      }
      return problems.length ? fail(problems.join("; ")) : pass(`${expectFiles.length + extraNames.length} assets`);
    },
  });

  if (!skipHash) {
    for (const a of expectFiles) {
      checks.push({
        id: `sha-${a.platform}-${a.kind}`,
        name: `Downloaded ${a.filename} matches the manifest checksum`,
        retry: false,
        run: async () => {
          if (!release) return fail("release was not loaded");
          const asset = (release.assets ?? []).find((x) => x.name === a.filename);
          if (!asset) return fail("asset missing");
          const url = token ? asset.url : asset.browser_download_url;
          const res = await fetchImpl(url, {
            redirect: "follow",
            headers: { accept: "application/octet-stream", "user-agent": "sse-vault-release-verify", ...(token ? { authorization: `Bearer ${token}` } : {}) },
            signal: AbortSignal.timeout(10 * 60_000),
          });
          if (!res.ok) return fail(`download failed: HTTP ${res.status}`);
          const { sha, bytes } = await sha256Stream(res);
          if (bytes !== a.sizeBytes) return fail(`downloaded ${bytes} bytes, expected ${a.sizeBytes}`);
          return sha === a.sha256 ? pass(sha.slice(0, 12)) : fail(`sha256 ${sha.slice(0, 12)}… != manifest ${a.sha256.slice(0, 12)}…`);
        },
      });
    }
  }
  return checks;
}

/* -------------------------------- reporting ------------------------------- */
export function renderMarkdown(title, report) {
  const icon = { pass: "✅", fail: "❌", warn: "⚠️", skip: "⏭️" };
  const lines = [
    `### ${report.ok ? "✅ VERIFIED" : "❌ NOT VERIFIED"}: ${title}`,
    "",
    "| | Check | Result |",
    "|---|---|---|",
    ...report.results.map((r) => `| ${icon[r.status]} | ${r.name}${r.required ? "" : " _(informational)_"} | ${String(r.detail).replace(/\|/g, "\\|").slice(0, 300)} |`),
  ];
  if (!report.ok) lines.push("", `**${report.failed.length} required check(s) failed.** This deployment must not be treated as successful.`);
  const warns = report.results.filter((r) => r.status === "warn");
  if (report.ok && warns.length) lines.push("", `Verified, with ${warns.length} informational warning(s) above.`);
  return lines.join("\n");
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const retries = Number(a.retries ?? 5);
  const delayMs = Number(a.delay ?? 10) * 1000;
  let checks = [];
  let title = a.profile;

  if (a.profile === "web") {
    if (!a["base-url"]) throw new Error("--base-url is required");
    checks = webChecks({ baseUrl: a["base-url"], expectCommit: a["expect-commit"] || null, expectApkVersion: a["expect-apk-version"] || null });
    title = `web deployment ${a["base-url"]}`;
  } else if (a.profile === "ota") {
    checks = otaChecks({
      publishText: readFileSync(a["publish-json"], "utf8"),
      viewText: a["view-json"] ? readFileSync(a["view-json"], "utf8") : null,
      runtimeVersion: a.runtime,
      platforms: String(a.platforms || "android").split(",").filter(Boolean),
      projectId: a["ota-project"] || null,
      channel: a.channel || "production",
      expectUpdateIds: Object.fromEntries(String(a["update-ids"] || "").split(",").filter(Boolean).map((p) => p.split("="))),
      probe: a.probe || "warn",
    });
    title = `OTA update (channel ${a.channel || "production"})`;
  } else if (a.profile === "release") {
    checks = releaseChecks({
      repo: a.repo,
      tag: a.tag,
      manifest: JSON.parse(readFileSync(a.manifest, "utf8")),
      token: process.env.GITHUB_TOKEN || "",
      skipHash: a["skip-hash"] === "true",
      expectPrerelease: a["expect-prerelease"] === "true",
    });
    title = `GitHub release ${a.tag}`;
  } else {
    throw new Error("--profile must be web, ota or release");
  }

  const report = await runChecks(checks, { retries, delayMs });
  const md = renderMarkdown(title, report);
  console.log(md);
  appendSummary(md);
  if (a["json-out"]) writeFileSync(a["json-out"], JSON.stringify(report, null, 2));
  if (!report.ok) {
    for (const f of report.failed) console.error(`::error title=${f.name}::${f.detail}`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(1);
  });
}
