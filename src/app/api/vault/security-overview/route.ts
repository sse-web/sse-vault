import { NextResponse } from "next/server";
import { requireUnlockedVaultSession, getVaultPinStatus } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { getRecentVaultActivity } from "@/lib/activity";
import { listSessions, summarizeSessions } from "@/lib/session-registry";
import type {
  SecurityActivityDTO,
  SecurityOverviewDTO,
  StoredBreachSummaryDTO,
} from "@/lib/device-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };
const ACTIVITY_LIMIT = 20;

/**
 * GET /api/vault/security-overview
 * Account-level signals for the Security Dashboard. Vault-item analysis
 * (weak/reused/2FA) is computed from the already-decrypted item list, so this
 * endpoint never returns passwords or secrets. Each section is gathered
 * independently: if one fails the others are still returned and the failed
 * section names are listed in `unavailable` so the UI can show a precise error.
 */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const [pinRes, sessionsRes, cfgRes, activityRes] = await Promise.allSettled([
    getVaultPinStatus(ctx.userId),
    listSessions(ctx.userId, ctx.sessionId),
    getVaultCollections().then(({ vaultPinConfigs }) =>
      vaultPinConfigs.findOne({ ownerUserId: ctx.userId })
    ),
    getRecentVaultActivity(ctx.userId, ACTIVITY_LIMIT),
  ]);

  const unavailable: string[] = [];

  const pin = pinRes.status === "fulfilled" ? pinRes.value : null;
  if (!pin) unavailable.push("account");

  const sessionList = sessionsRes.status === "fulfilled" ? sessionsRes.value : null;
  if (!sessionList) unavailable.push("sessions");

  const cfg = cfgRes.status === "fulfilled" ? cfgRes.value : null;
  if (cfgRes.status !== "fulfilled") unavailable.push("backup");

  const activity: SecurityActivityDTO[] = [];
  if (activityRes.status === "fulfilled") {
    for (const e of activityRes.value) {
      activity.push({
        id: `a_${e.id}`,
        kind: "activity",
        event: e.event,
        label: e.label,
        client: e.client,
        createdAt: e.createdAt,
      });
    }
  } else {
    unavailable.push("activity");
  }

  // Sign-ins / revocations from the session registry (kept ~30 days, longer
  // than the 24h activity log) so the dashboard has meaningful history.
  if (sessionList) {
    const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const s of sessionList) {
      if (new Date(s.createdAt).getTime() >= since && !s.createdApproximate) {
        activity.push({
          id: `s_${s.id}_in`,
          kind: "session",
          event: "session_started",
          label: `Signed in: ${s.deviceName}${s.current ? " (this device)" : ""}`,
          client: s.client,
          createdAt: s.createdAt,
        });
      }
      if (s.revokedAt && s.revokedReason !== "logout") {
        activity.push({
          id: `s_${s.id}_rev`,
          kind: "session",
          event: "session_revoked",
          label: `Session ended: ${s.deviceName}`,
          client: s.client,
          createdAt: s.revokedAt,
        });
      }
    }
  }
  activity.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  let breach: StoredBreachSummaryDTO | null = null;
  const rawBreach = (cfg as Record<string, unknown> | null)?.lastBreachCheck as
    | Record<string, unknown>
    | undefined;
  if (rawBreach?.checkedAt) {
    breach = {
      checkedAt: new Date(rawBreach.checkedAt as string | Date).toISOString(),
      checkedCount: Number(rawBreach.checkedCount || 0),
      compromised: Array.isArray(rawBreach.compromised)
        ? (rawBreach.compromised as Array<Record<string, unknown>>).map((c) => ({
            id: String(c.id),
            count: Number(c.count) || 0,
          }))
        : [],
      uncheckedCount: Number(rawBreach.uncheckedCount || 0),
      status: rawBreach.status === "partial" ? "partial" : "complete",
    };
  }

  const lastBackup = (cfg as Record<string, unknown> | null)?.lastEncryptedBackupAt;

  const body: SecurityOverviewDTO & { unavailable: string[] } = {
    generatedAt: new Date().toISOString(),
    account: {
      hasPin: Boolean(pin?.hasPin),
      autoLockMinutes: pin?.autoLockMinutes ?? 1,
      webAuthnCount: pin?.webAuthnCount ?? 0,
      hasSecurityQuestions: Boolean(pin?.hasSecurityQuestions),
      emailAlertsEnabled: pin?.emailAlertsEnabled !== false,
      emailAlertsConfigured: Boolean(pin?.emailAlertsConfigured),
    },
    sessions: sessionList ? summarizeSessions(sessionList) : null,
    backup: {
      lastEncryptedBackupAt: lastBackup
        ? new Date(lastBackup as string | Date).toISOString()
        : null,
    },
    breach,
    activity: activity.slice(0, ACTIVITY_LIMIT),
    unavailable,
  };

  return NextResponse.json(body, { headers: NO_CACHE });
}
