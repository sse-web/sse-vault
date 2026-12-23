import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

function view(cfg: Record<string, unknown> | null) {
  const m = (cfg?.breachMonitor || {}) as Record<string, unknown>;
  return {
    enabled: m.enabled === true,
    frequency: m.frequency === "weekly" ? "weekly" : "daily",
    lastRunAt: m.lastRunAt ? new Date(m.lastRunAt as Date).toISOString() : null,
    nextRunAt: m.enabled === true && m.nextRunAt ? new Date(m.nextRunAt as Date).toISOString() : null,
    lastError: typeof m.lastError === "string" ? m.lastError : null,
    // The scheduler is an optional external trigger (see docs). Without CRON_SECRET it cannot run.
    schedulerConfigured: Boolean((process.env.CRON_SECRET || "").trim()),
  };
}

/** GET /api/vault/breach-monitor: scheduled-check settings. */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: guard.session.userId });
  return NextResponse.json({ ok: true, ...view(cfg as Record<string, unknown> | null) }, { headers: NO_CACHE });
}

const putSchema = z
  .object({ enabled: z.boolean(), frequency: z.enum(["daily", "weekly"]).default("daily") })
  .strict();

/** PUT /api/vault/breach-monitor { enabled, frequency }: opt in/out of scheduled checks. */
export async function PUT(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.breachMonitorConfig, ctx.userId);
  if (limited) return limited;

  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid settings.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }
  const { enabled, frequency } = parsed.data;
  const { vaultPinConfigs } = await getVaultCollections();
  const now = Date.now();

  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    {
      $set: {
        breachMonitor: {
          enabled,
          frequency,
          // The account email is kept ONLY so a scheduled run (which has no
          // session) can send an alert; it is removed when monitoring is turned off.
          notifyEmail: enabled ? ctx.email || null : null,
          notifyName: enabled ? ctx.name || null : null,
          nextRunAt: enabled ? new Date(now + 60_000) : null,
          lastRunAt: null,
          lastError: null,
        },
        updatedAt: new Date(now),
      },
    }
  );
  await logVaultActivity(
    ctx.userId,
    "breach_monitor",
    enabled ? `Enabled ${frequency} scheduled breach checks` : "Disabled scheduled breach checks"
  );
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  return NextResponse.json({ ok: true, ...view(cfg as Record<string, unknown> | null) }, { headers: NO_CACHE });
}
