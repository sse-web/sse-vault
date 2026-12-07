import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { listNotifications, markNotificationsRead } from "@/lib/notifications";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

/** GET /api/vault/notifications?limit=30&unread=1 : the caller's own notifications only. */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { searchParams } = new URL(req.url);
  const limit = Number.parseInt(searchParams.get("limit") || "30", 10);
  try {
    const out = await listNotifications(guard.session.userId, {
      limit: Number.isFinite(limit) ? limit : 30,
      unreadOnly: searchParams.get("unread") === "1",
    });
    return NextResponse.json({ ok: true, ...out }, { headers: NO_CACHE });
  } catch (err) {
    console.error("GET /api/vault/notifications failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json({ error: "Could not load notifications." }, { status: 503, headers: NO_CACHE });
  }
}

const markSchema = z.union([
  z.object({ action: z.literal("read_all") }).strict(),
  z.object({ action: z.literal("read"), ids: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1).max(100) }).strict(),
]);

/** POST /api/vault/notifications { action: "read", ids } | { action: "read_all" } */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const limited = await rateLimitResponse(RATE_RULES.notificationRead, guard.session.userId);
  if (limited) return limited;

  const parsed = markSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }
  try {
    const updated = await markNotificationsRead(
      guard.session.userId,
      parsed.data.action === "read_all" ? "all" : parsed.data.ids
    );
    return NextResponse.json({ ok: true, updated }, { headers: NO_CACHE });
  } catch {
    return NextResponse.json({ error: "Could not update notifications." }, { status: 503, headers: NO_CACHE });
  }
}
