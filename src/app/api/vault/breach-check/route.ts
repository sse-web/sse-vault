import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { breachSetKey, readStoredBreach, runBreachCheckForUser, toSummary } from "@/lib/breach";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_CACHE = { "Cache-Control": "no-store" };
/** Re-use the last stored result instead of querying again if checked very recently. */
const COOLDOWN_MS = 30_000;

/** GET: the last stored breach-check summary (no network call, no passwords). */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: guard.session.userId });
  return NextResponse.json(
    { ok: true, last: readStoredBreach(cfg as Record<string, unknown> | null) },
    { headers: NO_CACHE }
  );
}

const bodySchema = z.object({ force: z.boolean().optional().default(false) }).strict();

/**
 * POST: runs a HIBP k-anonymity check (see src/lib/breach.ts). Only the first 5
 * characters of each SHA-1 leave the server. Results for unchanged passwords are
 * served from a 7-day cache unless `force: true`. A lookup that fails is reported
 * as UNCHECKED, never as safe.
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const limited = await rateLimitResponse(RATE_RULES.breachCheck, ctx.userId);
  if (limited) return limited;

  const raw = await req.json().catch(() => ({}));
  const parsedBody = bodySchema.safeParse(raw && typeof raw === "object" ? raw : {});
  if (!parsedBody.success) {
    return NextResponse.json({ error: "Invalid request.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }
  const force = parsedBody.data.force;

  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const previous = readStoredBreach(cfg as Record<string, unknown> | null);
  if (previous && Date.now() - new Date(previous.checkedAt).getTime() < COOLDOWN_MS) {
    return NextResponse.json({ ok: true, cached: true, source: "recent", ...previous }, { headers: NO_CACHE });
  }

  try {
    const run = await runBreachCheckForUser(ctx.userId, { force });
    const summary = toSummary(run);

    // Persist ONLY ids/counts/timestamps: no passwords, no hashes.
    await vaultPinConfigs
      .updateOne(
        { ownerUserId: ctx.userId },
        { $set: { lastBreachCheck: { ...summary, checkedAt: new Date(summary.checkedAt) } } }
      )
      .catch(() => {});

    await logVaultActivity(
      ctx.userId,
      "breach_check",
      `Breach check: ${summary.compromised.length} found, ${summary.uncheckedCount} unchecked, ${run.cacheHits} from cache`
    );

    if (summary.compromised.length > 0) {
      void notify({
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        type: "breach_found",
        dedupeKey: `breach:${breachSetKey(summary.compromised)}`,
        title: "Breached passwords found",
        body: `${summary.compromised.length} saved password${summary.compromised.length === 1 ? " was" : "s were"} found in public data breaches. Open the Security Dashboard to see which accounts to update.`,
      });
    }

    return NextResponse.json(
      { ok: true, ...summary, cacheHits: run.cacheHits, source: run.cacheHits > 0 ? "mixed" : "live" },
      { headers: NO_CACHE }
    );
  } catch (err) {
    console.error("POST /api/vault/breach-check failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json(
      { error: "Could not run the breach check right now. Please try again.", code: "BREACH_CHECK_FAILED" },
      { status: 503, headers: NO_CACHE }
    );
  }
}
