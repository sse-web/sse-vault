import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { serializeVaultDoc } from "@/lib/vault-serializer";
import { REAUTH_HEADER, reauthRequiredResponseBody, verifyReauthToken } from "@/lib/reauth";
import { RATE_RULES, rateLimitResponse } from "@/lib/rate-limit";
import { logVaultActivity } from "@/lib/activity";
import { sensitiveKeys } from "@/lib/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * POST /api/vault/{id}/reveal
 * Returns the full (sensitive) details of ONE wallet record. Requires a recent
 * PIN re-authentication (header x-vault-reauth from POST /api/vault/reauth).
 * Ownership is enforced in the query; foreign and unknown ids are both 404.
 * The audit entry records that a reveal happened (kind only, never values).
 */
export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const limited = await rateLimitResponse(RATE_RULES.walletReveal, ctx.userId);
  if (limited) return limited;

  const { id } = await context.params;
  if (!ObjectId.isValid(id)) {
    return NextResponse.json({ error: "Invalid id.", code: "INVALID_ID" }, { status: 400, headers: NO_CACHE });
  }
  if (!verifyReauthToken(req.headers.get(REAUTH_HEADER), { userId: ctx.userId, sessionId: ctx.sessionId })) {
    return NextResponse.json(reauthRequiredResponseBody(), { status: 403, headers: NO_CACHE });
  }

  const { vaultItems } = await getVaultCollections();
  const doc = await vaultItems.findOne({
    _id: new ObjectId(id),
    ownerUserId: ctx.userId,
    entryType: "card",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  });
  if (!doc) {
    return NextResponse.json({ error: "Wallet record not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }
  const item = serializeVaultDoc(doc);
  if (item.decryptionStatus === "locked" || !item.walletKind || !item.walletDetails) {
    return NextResponse.json(
      { error: "This record cannot be decrypted with the current key.", code: "LOCKED_ITEM" },
      { status: 409, headers: NO_CACHE }
    );
  }
  await logVaultActivity(ctx.userId, "wallet_reveal", `Revealed a ${item.walletKind} wallet record (re-authenticated)`);
  return NextResponse.json(
    { ok: true, walletKind: item.walletKind, walletDetails: item.walletDetails, sensitiveKeys: sensitiveKeys(item.walletKind) },
    { headers: NO_CACHE }
  );
}
