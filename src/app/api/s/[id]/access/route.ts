import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { accessShare, isValidShareId } from "@/lib/share-service";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

const bodySchema = z.object({ passcode: z.string().max(64).optional() }).strict();

function limiterSubject(req: Request, id: string): string {
  const ip = (req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown").split(",")[0].trim();
  const secret = process.env.SESSION_SECRET || process.env.VAULT_ENCRYPTION_SECRET || "dev-share-limiter";
  // Hashed so no raw address is stored in the rate-limit collection.
  return crypto.createHmac("sha256", secret).update(`${ip}|${id}`).digest("hex").slice(0, 24);
}

/**
 * POST /api/s/{id}/access { passcode? }: PUBLIC. Consumes one view and returns
 * the still-encrypted payload. POST (not GET) so crawlers and link previewers
 * cannot trigger it. The decryption key never reaches the server (it lives in
 * the link's #fragment); the browser decrypts locally.
 */
export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const unavailable = NextResponse.json(
    { error: "This link is no longer available.", code: "UNAVAILABLE" },
    { status: 404, headers: HEADERS }
  );
  if (!isValidShareId(id)) return unavailable;

  const limited = await rateLimitResponse(RATE_RULES.shareAccess, limiterSubject(req, id));
  if (limited) return limited;

  const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request.", code: "INVALID_INPUT" }, { status: 400, headers: HEADERS });
  }

  try {
    const r = await accessShare(id, parsed.data.passcode, {
      ip: req.headers.get("x-forwarded-for"),
      userAgent: req.headers.get("user-agent"),
    });
    if (r.ok) {
      return NextResponse.json(
        { ok: true, iv: r.iv, ciphertext: r.ciphertext, viewsLeft: r.viewsLeft, expiresAt: r.expiresAt },
        { headers: HEADERS }
      );
    }
    switch (r.reason) {
      case "passcode_required":
        return NextResponse.json({ error: "This link needs a passcode.", code: "PASSCODE_REQUIRED" }, { status: 401, headers: HEADERS });
      case "passcode_wrong":
        return NextResponse.json(
          { error: `Wrong passcode. ${r.attemptsLeft} attempt(s) left.`, code: "PASSCODE_WRONG", attemptsLeft: r.attemptsLeft },
          { status: 401, headers: HEADERS }
        );
      case "locked":
        return NextResponse.json(
          { error: "Too many wrong passcodes. Try again later.", code: "LOCKED", retryAfterSec: r.retryAfterSec },
          { status: 429, headers: { ...HEADERS, "Retry-After": String(r.retryAfterSec ?? 900) } }
        );
      default:
        return unavailable;
    }
  } catch (err) {
    console.error("POST /api/s/[id]/access failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json({ error: "Temporarily unavailable." }, { status: 503, headers: HEADERS });
  }
}
