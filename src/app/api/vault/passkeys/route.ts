import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { toPasskeyDTO, type StoredWebAuthnCredential } from "@/lib/webauthn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };

/**
 * GET /api/vault/passkeys
 * Lists the caller's registered passkeys with their metadata. Only PUBLIC
 * information is stored for a passkey (the private key never leaves the
 * authenticator) and even the stored public key / raw credential id are not
 * returned here.
 */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: guard.session.userId });
  const creds: StoredWebAuthnCredential[] = Array.isArray(doc?.webauthnCredentials)
    ? (doc.webauthnCredentials as StoredWebAuthnCredential[])
    : [];
  return NextResponse.json(
    { ok: true, passkeys: creds.map(toPasskeyDTO), max: 8 },
    { headers: NO_CACHE }
  );
}
