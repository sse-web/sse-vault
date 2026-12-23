import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import {
  isSseEmailConfigured,
  maskEmailAddress,
  sendVaultTestEmail,
} from "@/lib/sse-email";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  if (!isSseEmailConfigured()) {
    return NextResponse.json(
      {
        error:
          "SSE Vault email credentials are not configured. Set SSE_EMAIL_CLIENT_ID and SSE_EMAIL_CLIENT_SECRET in Vercel.",
      },
      { status: 503, headers: NO_CACHE }
    );
  }

  const res = await sendVaultTestEmail({
    to: ctx.email,
    name: ctx.name,
  });

  if (!res.ok) {
    return NextResponse.json(
      {
        error: res.error || "Failed to send test email.",
        hint: res.hint || null,
      },
      { status: 502, headers: NO_CACHE }
    );
  }

  await logVaultActivity(
    ctx.userId,
    "email_alert",
    `Sent test security email to ${maskEmailAddress(ctx.email)}`
  );

  return NextResponse.json(
    {
      ok: true,
      sentTo: maskEmailAddress(ctx.email),
      from: res.from || "SSE Vault",
      provider: res.provider || "sse-accounts",
    },
    { status: 200, headers: NO_CACHE }
  );
}
