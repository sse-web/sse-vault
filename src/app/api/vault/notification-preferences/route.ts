import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { isSseEmailConfigured } from "@/lib/sse-email";
import { EVENT_META, NOTIFICATION_TYPES, prefsUpdateSchema, resolvePrefs, EMAIL_SENT_ELSEWHERE } from "@/lib/notifications";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

function body(cfg: Record<string, unknown> | null) {
  const prefs = resolvePrefs(cfg?.notificationPrefs);
  return {
    ok: true,
    emailConfigured: isSseEmailConfigured(),
    // Master email switch lives in the existing "Email security alerts" setting.
    emailMasterEnabled: cfg?.emailAlertsEnabled !== false,
    events: NOTIFICATION_TYPES.map((t) => ({
      type: t,
      label: EVENT_META[t].label,
      description: EVENT_META[t].description,
      severity: EVENT_META[t].severity,
      inApp: prefs[t].inApp,
      email: prefs[t].email,
      emailEditable: !EMAIL_SENT_ELSEWHERE.has(t),
    })),
  };
}

/** GET /api/vault/notification-preferences */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: guard.session.userId });
  return NextResponse.json(body(cfg as Record<string, unknown> | null), { headers: NO_CACHE });
}

/** PUT /api/vault/notification-preferences { events: { [type]: { inApp, email } } } (partial updates allowed) */
export async function PUT(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;
  const limited = await rateLimitResponse(RATE_RULES.notificationPrefs, ctx.userId);
  if (limited) return limited;

  const parsed = prefsUpdateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid notification settings.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }

  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const merged = resolvePrefs({ events: { ...(cfg?.notificationPrefs?.events || {}), ...parsed.data.events } });
  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { notificationPrefs: { events: merged, updatedAt: new Date() }, updatedAt: new Date() } }
  );
  await logVaultActivity(ctx.userId, "notification_prefs", "Updated security notification preferences");
  const next = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  return NextResponse.json(body(next as Record<string, unknown> | null), { headers: NO_CACHE });
}
