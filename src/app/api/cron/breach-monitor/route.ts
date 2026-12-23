import crypto from "crypto";
import { NextResponse } from "next/server";
import { getVaultCollections } from "@/lib/mongodb";
import { FREQUENCY_MS, breachSetKey, runBreachCheckForUser, toSummary } from "@/lib/breach";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_CACHE = { "Cache-Control": "no-store" };
const LEASE_MS = 30 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;

function authorized(req: Request, secret: string): boolean {
  const header = req.headers.get("authorization") || "";
  const given = Buffer.from(header.replace(/^Bearer\s+/i, "").trim());
  const expected = Buffer.from(secret);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * GET /api/cron/breach-monitor
 * OPTIONAL scheduled breach checks. Does nothing unless CRON_SECRET is set and
 * an external scheduler (Vercel Cron, GitHub Actions, cron-job.org, ...) calls
 * this with `Authorization: Bearer <CRON_SECRET>`. Only users who opted in via
 * Settings are processed. Work is bounded (BREACH_CRON_MAX_USERS, default 20,
 * and ~50 s), each user is leased before processing so overlapping runs do not
 * double-check, and the response contains counts only.
 */
export async function GET(req: Request) {
  const secret = (process.env.CRON_SECRET || "").trim();
  if (!secret) {
    return NextResponse.json({ error: "Scheduled checks are not configured.", code: "NOT_CONFIGURED" }, { status: 503, headers: NO_CACHE });
  }
  if (!authorized(req, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_CACHE });
  }

  const started = Date.now();
  const max = Math.min(Math.max(Number.parseInt(process.env.BREACH_CRON_MAX_USERS || "20", 10) || 20, 1), 200);
  const { vaultPinConfigs } = await getVaultCollections();
  const due = await vaultPinConfigs
    .find({ "breachMonitor.enabled": true, "breachMonitor.nextRunAt": { $lte: new Date() } })
    .limit(max)
    .toArray();

  let processed = 0;
  let alerted = 0;
  let failed = 0;

  for (const cfg of due) {
    if (Date.now() - started > 50_000) break;
    const userId = String(cfg.ownerUserId);
    const monitor = (cfg.breachMonitor || {}) as Record<string, unknown>;

    // Lease: only one runner may take this user per interval.
    const claim = await vaultPinConfigs.updateOne(
      { ownerUserId: userId, "breachMonitor.enabled": true, "breachMonitor.nextRunAt": { $lte: new Date() } },
      { $set: { "breachMonitor.nextRunAt": new Date(Date.now() + LEASE_MS) } }
    );
    if (claim.matchedCount !== 1) continue;

    try {
      const run = await runBreachCheckForUser(userId);
      const summary = toSummary(run);
      const freq = monitor.frequency === "weekly" ? "weekly" : "daily";
      await vaultPinConfigs.updateOne(
        { ownerUserId: userId },
        {
          $set: {
            lastBreachCheck: { ...summary, checkedAt: new Date(summary.checkedAt) },
            "breachMonitor.lastRunAt": new Date(),
            "breachMonitor.nextRunAt": new Date(Date.now() + (summary.status === "partial" ? RETRY_MS : FREQUENCY_MS[freq])),
            "breachMonitor.lastError": null,
          },
        }
      );
      processed += 1;
      if (summary.compromised.length > 0) {
        const r = await notify({
          userId,
          email: (monitor.notifyEmail as string | null) || null,
          name: (monitor.notifyName as string | null) || null,
          type: "breach_found",
          dedupeKey: `breach:${breachSetKey(summary.compromised)}`,
          title: "Breached passwords found",
          body: `A scheduled check found ${summary.compromised.length} saved password${summary.compromised.length === 1 ? "" : "s"} in public data breaches. Open the Security Dashboard to see which accounts to update.`,
          storedPrefs: cfg.notificationPrefs,
          emailMasterEnabled: cfg.emailAlertsEnabled !== false,
        });
        if (r.status === "sent") alerted += 1;
      }
    } catch (err) {
      failed += 1;
      await vaultPinConfigs
        .updateOne(
          { ownerUserId: userId },
          {
            $set: {
              "breachMonitor.nextRunAt": new Date(Date.now() + RETRY_MS),
              "breachMonitor.lastError": "Last scheduled check failed; will retry.",
            },
          }
        )
        .catch(() => {});
      console.error("[cron/breach-monitor] user check failed:", err instanceof Error ? err.name : "unknown");
    }
  }

  return NextResponse.json({ ok: true, due: due.length, processed, alerted, failed }, { headers: NO_CACHE });
}
