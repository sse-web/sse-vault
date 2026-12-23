import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession, verifyVaultPinHash, MAX_FAILED_ATTEMPTS, LOCKOUT_MS } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { mintReauthToken, REAUTH_TTL_MS } from "@/lib/reauth";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";
import { notify } from "@/lib/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };
const bodySchema = z.object({ pin: z.string().regex(/^\d{6}$/, "Enter your 6-digit Vault PIN.") });

/**
 * POST /api/vault/reauth { pin }
 * Re-verifies the Vault PIN and returns a 5-minute, session-bound token for
 * sensitive actions. Wrong PINs here count toward the SAME persistent lockout
 * as normal unlocks, so this endpoint cannot be used to brute-force the PIN.
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const limited = await rateLimitResponse(RATE_RULES.reauth, ctx.userId);
  if (limited) return limited;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid request.", code: "INVALID_INPUT" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  if (!cfg?.pinHash || !cfg?.pinSalt) {
    return NextResponse.json(
      { error: "No Vault PIN is configured.", code: "NO_PIN" },
      { status: 400, headers: NO_CACHE }
    );
  }

  const lockedUntil = cfg.lockedUntil ? new Date(cfg.lockedUntil as string | Date) : null;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    const secs = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
    return NextResponse.json(
      { error: `Too many wrong attempts. Try again in ${secs}s.`, code: "LOCKED", lockedUntil: lockedUntil.toISOString() },
      { status: 429, headers: { ...NO_CACHE, "Retry-After": String(secs) } }
    );
  }

  const ok = verifyVaultPinHash(parsed.data.pin, String(cfg.pinHash), String(cfg.pinSalt));
  if (!ok) {
    const nextFails = Number(cfg.failedAttempts || 0) + 1;
    const shouldLock = nextFails >= MAX_FAILED_ATTEMPTS;
    const nextLocked = shouldLock ? new Date(Date.now() + LOCKOUT_MS) : null;
    await vaultPinConfigs.updateOne(
      { ownerUserId: ctx.userId },
      { $set: { failedAttempts: shouldLock ? 0 : nextFails, lockedUntil: nextLocked, updatedAt: new Date() } }
    );
    await logVaultActivity(
      ctx.userId,
      "pin_failed",
      shouldLock
        ? "Re-authentication lockout after 5 failed PIN attempts"
        : `Failed re-authentication PIN attempt (${nextFails}/${MAX_FAILED_ATTEMPTS})`
    );
    if (shouldLock) {
      void notify({
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        type: "suspicious_activity",
        dedupeKey: `reauth_lockout:${Math.floor(Date.now() / 3_600_000)}`,
        title: "Repeated wrong PIN attempts",
        body: "There were 5 wrong Vault PIN attempts while confirming a sensitive action. The vault was temporarily locked for re-authentication.",
      });
    }
    return NextResponse.json(
      {
        error: shouldLock
          ? "Too many incorrect PINs. Try again in 2 minutes."
          : `Incorrect PIN. ${MAX_FAILED_ATTEMPTS - nextFails} attempt(s) remaining.`,
        code: shouldLock ? "LOCKED" : "WRONG_PIN",
        lockedUntil: nextLocked ? nextLocked.toISOString() : null,
      },
      { status: shouldLock ? 429 : 401, headers: NO_CACHE }
    );
  }

  await vaultPinConfigs.updateOne(
    { ownerUserId: ctx.userId },
    { $set: { failedAttempts: 0, lockedUntil: null } }
  );
  const { token, expiresAt } = mintReauthToken({ userId: ctx.userId, sessionId: ctx.sessionId });
  return NextResponse.json(
    { ok: true, reauthToken: token, expiresAt: new Date(expiresAt).toISOString(), expiresInSec: REAUTH_TTL_MS / 1000 },
    { headers: NO_CACHE }
  );
}
