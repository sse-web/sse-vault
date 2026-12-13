#!/usr/bin/env node
/**
 * Release notification (Discord, Slack or any JSON webhook).
 *
 *   node scripts/release/release-notify.mjs --manifest release-manifest.json --release-url <url> \
 *        [--notes-file release-notes.md] [--existing-assets "a.apk,b.ipa,release-notification.json"] \
 *        [--marker-out release-notification.json] [--dry-run]
 *   env: RELEASE_WEBHOOK_URL (secret). Without it nothing is sent and the job succeeds with a notice.
 *
 * Safety
 *  - The message is built ONLY from an allow-list of fields (version, date, platforms, release link, notes excerpt).
 *  - Everything passes through redact(): token/key patterns and the webhook URL itself are removed.
 *  - Duplicate protection: a release that already has the marker asset `release-notification.json` is skipped;
 *    after a successful send the workflow uploads that marker to the release.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appendSummary, nowIso, parseArgs, redact, setOutput } from "./lib.mjs";

export const MARKER_NAME = "release-notification.json";
const PLATFORM_LABEL = { android: "Android", ios: "iOS", windows: "Windows", macos: "macOS", linux: "Linux" };

export function shouldNotify(existingAssetNames = []) {
  return !existingAssetNames.includes(MARKER_NAME);
}

/** First meaningful lines of the release notes as plain text, capped. */
export function notesExcerpt(markdown, maxChars = 600) {
  if (!markdown) return "";
  const lines = markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^#{1,6}\s*/, "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trimEnd())
    .filter((l) => l.trim());
  let out = "";
  for (const l of lines) {
    const next = out ? `${out}\n${l}` : l;
    if (next.length > maxChars) {
      out = out ? `${out}\n…` : `${l.slice(0, maxChars - 1)}…`;
      break;
    }
    out = next;
  }
  return out;
}

export function buildMessage({ manifest, releaseUrl, notesMarkdown = "" }) {
  const r = manifest.release;
  const platforms = [...new Set(manifest.artifacts.map((a) => PLATFORM_LABEL[a.platform] ?? a.platform))];
  return {
    title: `SSE Vault ${r.version} ${r.type === "ota" ? "(instant update)" : "released"}`,
    version: r.version,
    date: r.date,
    channel: r.channel,
    platforms,
    url: releaseUrl,
    notes: notesExcerpt(notesMarkdown),
  };
}

/** Shape the message for the webhook flavour inferred from its URL. */
export function formatPayload(webhookUrl, m) {
  const host = (() => {
    try {
      return new URL(webhookUrl).hostname;
    } catch {
      return "";
    }
  })();
  const platformLine = `Platforms: ${m.platforms.join(", ")}`;
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    return {
      content: null,
      embeds: [{ title: m.title, url: m.url, description: m.notes || "No release notes.", fields: [{ name: "Platforms", value: m.platforms.join(", "), inline: true }, { name: "Channel", value: m.channel, inline: true }], timestamp: m.date }],
    };
  }
  if (host === "hooks.slack.com") {
    return {
      text: `${m.title}`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: m.title.slice(0, 150) } },
        { type: "section", text: { type: "mrkdwn", text: `${platformLine}\n<${m.url}|View release>${m.notes ? `\n\n${m.notes}` : ""}`.slice(0, 2900) } },
      ],
    };
  }
  return { event: "release.published", ...m };
}

export async function send({ webhookUrl, payload, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 3 }) {
  let lastStatus = 0;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: res.status };
      if (res.status < 500 && res.status !== 429) break; // a client error will not fix itself
    } catch {
      lastStatus = 0;
    }
    if (i < attempts - 1) await sleep(1500 * (i + 1));
  }
  // The status code is useful; the URL and body are not logged.
  return { ok: false, status: lastStatus };
}

async function main() {
  const a = parseArgs(process.argv.slice(2), { bool: ["dry-run"] });
  const webhook = (process.env.RELEASE_WEBHOOK_URL || "").trim();
  const existing = String(a["existing-assets"] || "").split(",").map((s) => s.trim()).filter(Boolean);

  if (!shouldNotify(existing)) {
    console.log("A notification was already sent for this release. Skipping (duplicate protection).");
    setOutput("sent", "false");
    setOutput("reason", "duplicate");
    return;
  }
  if (!webhook) {
    console.log("RELEASE_WEBHOOK_URL is not configured: no notification sent.");
    appendSummary("ℹ️ Release notification skipped: `RELEASE_WEBHOOK_URL` is not configured.");
    setOutput("sent", "false");
    setOutput("reason", "not_configured");
    return;
  }

  const manifest = JSON.parse(readFileSync(a.manifest, "utf8"));
  let notes = "";
  try {
    notes = a["notes-file"] ? readFileSync(a["notes-file"], "utf8") : "";
  } catch {
    notes = "";
  }
  const message = buildMessage({ manifest, releaseUrl: a["release-url"], notesMarkdown: notes });
  const clean = JSON.parse(redact(JSON.stringify(message), [webhook]));
  const payload = formatPayload(webhook, clean);

  if (a["dry-run"]) {
    console.log(JSON.stringify(payload, null, 2));
    setOutput("sent", "false");
    setOutput("reason", "dry_run");
    return;
  }

  const result = await send({ webhookUrl: webhook, payload });
  if (!result.ok) {
    console.error(`::warning::Release notification failed (HTTP ${result.status || "network error"}). The release itself is unaffected.`);
    appendSummary(`⚠️ Release notification **failed** (HTTP ${result.status || "network error"}). The release is published; resend manually if needed.`);
    setOutput("sent", "false");
    setOutput("reason", "failed");
    process.exit(0); // never fail a release because of a chat webhook
  }
  if (a["marker-out"]) {
    writeFileSync(a["marker-out"], JSON.stringify({ sentAt: nowIso(), version: message.version, platforms: message.platforms }) + "\n");
  }
  appendSummary(`📣 Release notification sent for **${message.version}** (${message.platforms.join(", ")}).`);
  setOutput("sent", "true");
  setOutput("reason", "sent");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`::warning::${redact(e.message, [process.env.RELEASE_WEBHOOK_URL || ""])}`);
    process.exit(0);
  });
}
