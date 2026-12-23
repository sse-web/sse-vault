import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { getAppBaseUrl } from "@/lib/auth";
import { serializeVaultDoc } from "@/lib/vault-serializer";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";
import { buildSharePayload, createShare, createShareSchema, type ShareField } from "@/lib/share-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * POST /api/vault/share
 *
 * Creates a revocable, time-limited share link. Backward compatible with the
 * previous contract ({ itemId, expiresMinutes: "10"|"60"|"1440" } ->
 * { ok, url, expiresAt }), with optional extras: maxViews, fields, passcode and
 * longer expiries.
 *
 * The returned URL is `/s/<id>#<key>`. The decryption key exists ONLY in the
 * URL fragment and in this one response; it is not stored and is not
 * recoverable. If the owner loses the link they must revoke it and create a
 * new one.
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const limited = await rateLimitResponse(RATE_RULES.shareCreate, ctx.userId);
  if (limited) return limited;

  const parsed = createShareSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid share request.", code: "INVALID_INPUT" },
      { status: 400, headers: NO_CACHE }
    );
  }
  const d = parsed.data;
  if (!ObjectId.isValid(d.itemId)) {
    return NextResponse.json({ error: "Entry not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }

  // Strict ownership: the entry must belong to the caller and not be in the trash.
  const { vaultItems } = await getVaultCollections();
  const doc = await vaultItems.findOne({
    _id: new ObjectId(d.itemId),
    ownerUserId: ctx.userId,
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  });
  if (!doc) {
    return NextResponse.json({ error: "Entry not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }

  const item = serializeVaultDoc(doc);
  const built = buildSharePayload(item, d.fields as ShareField[] | undefined);
  if (!built.ok) {
    return NextResponse.json({ error: built.error, code: built.code }, { status: 400, headers: NO_CACHE });
  }

  try {
    const r = await createShare({
      ownerUserId: ctx.userId,
      itemId: d.itemId,
      payload: built.payload,
      expiresMinutes: d.expiresMinutes,
      maxViews: d.maxViews,
      passcode: d.passcode,
      info: { ip: req.headers.get("x-forwarded-for"), userAgent: req.headers.get("user-agent") },
    });
    if (!r.ok) {
      return NextResponse.json({ error: r.error, code: r.code }, { status: 409, headers: NO_CACHE });
    }
    await logVaultActivity(
      ctx.userId,
      "share_created",
      `Created a share link (${d.maxViews} view${d.maxViews === 1 ? "" : "s"}, ${d.expiresMinutes} min${d.passcode ? ", passcode" : ""})`
    );
    return NextResponse.json(
      {
        ok: true,
        // The key is in the FRAGMENT: browsers never send it to any server.
        url: `${getAppBaseUrl()}/s/${r.id}#${r.key}`,
        shareId: r.id,
        expiresAt: r.expiresAt.toISOString(),
        maxViews: d.maxViews,
        hasPasscode: Boolean(d.passcode),
        fields: built.payload.fields.map((f) => f.label),
      },
      { status: 201, headers: NO_CACHE }
    );
  } catch (err) {
    console.error("POST /api/vault/share failed:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json({ error: "Could not create the share link. Please try again." }, { status: 503, headers: NO_CACHE });
  }
}
