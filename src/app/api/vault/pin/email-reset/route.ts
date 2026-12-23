import { NextResponse } from "next/server";
import { z } from "zod";
import { getVaultCollections } from "@/lib/mongodb";
import { getVaultSession } from "@/lib/session";
import {
  applyPinUnlockCookie,
  consumeEmailPinResetToken,
  hashVaultPin,
  inspectEmailPinResetToken,
  sanitizeAutoLockMinutes,
} from "@/lib/vault-pin";
import { logVaultActivity } from "@/lib/activity";
import { maskEmailAddress, sendPinChangedEmail } from "@/lib/sse-email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

const postSchema = z.object({
  token: z.string().trim().min(20).max(256),
  newPin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "PIN must be exactly 6 digits."),
  confirmPin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "PIN must be exactly 6 digits."),
});

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const token = (searchParams.get("token") || "").trim();
  const info = await inspectEmailPinResetToken(token);
  if (!info.valid) {
    return NextResponse.json(
      {
        valid: false,
        error: "This PIN reset link is invalid, expired, or already used.",
      },
      { status: 404, headers: NO_CACHE }
    );
  }
  return NextResponse.json(
    {
      valid: true,
      email: info.email ? maskEmailAddress(info.email) : null,
      expiresAt: info.expiresAt,
    },
    { status: 200, headers: NO_CACHE }
  );
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid PIN reset data." },
      { status: 400, headers: NO_CACHE }
    );
  }

  const d = parsed.data;
  if (d.newPin !== d.confirmPin) {
    return NextResponse.json(
      { error: "New PINs do not match." },
      { status: 400, headers: NO_CACHE }
    );
  }

  const consumed = await consumeEmailPinResetToken(d.token);
  if (!consumed.ok) {
    return NextResponse.json(
      { error: consumed.error },
      { status: 400, headers: NO_CACHE }
    );
  }

  const { vaultPinConfigs } = await getVaultCollections();
  const existing = await vaultPinConfigs.findOne({
    ownerUserId: consumed.ownerUserId,
  });

  const { hash, salt } = hashVaultPin(d.newPin);
  const nextVersion = Number(existing?.pinVersion || 0) + 1;
  const autoLockMinutes = sanitizeAutoLockMinutes(
    existing?.autoLockMinutes ?? 1
  );
  const now = new Date();

  await vaultPinConfigs.updateOne(
    { ownerUserId: consumed.ownerUserId },
    {
      $set: {
        ownerUserId: consumed.ownerUserId,
        pinHash: hash,
        pinSalt: salt,
        pinVersion: nextVersion,
        autoLockMinutes,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true }
  );

  await logVaultActivity(
    consumed.ownerUserId,
    "pin_reset",
    "Reset 6-digit Vault PIN via Email Reset Link"
  );

  if (existing?.emailAlertsEnabled !== false && consumed.email) {
    void sendPinChangedEmail({
      to: consumed.email,
      methodLabel: "Reset via Email Link",
      clientLabel: "SSE Vault Web Browser",
    });
  }

  const res = NextResponse.json(
    { ok: true, message: "Your 6-digit Vault PIN has been reset." },
    { status: 200, headers: NO_CACHE }
  );

  // If the same user already has an active browser session, also apply the fresh unlock cookie
  const currentSess = await getVaultSession().catch(() => null);
  if (currentSess && currentSess.userId === consumed.ownerUserId) {
    applyPinUnlockCookie(res, {
      userId: consumed.ownerUserId,
      pinVersion: nextVersion,
      autoLockMinutes,
    });
  }

  return res;
}
