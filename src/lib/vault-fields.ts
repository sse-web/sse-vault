/**
 * Server-side preparation of the Phase 3 item fields (tags, folder, wallet,
 * note format) shared by create, update and import. Everything user supplied
 * is validated here; nothing is trusted from the client.
 */

import { encryptSecret } from "./crypto";
import { ownedFolderId } from "./folders";
import { normalizeTags } from "./organize";
import { isWalletKind, mapToCardDetails, validateWalletDetails, type WalletKind } from "./wallet";

export type Prepared<T> = ({ ok: true } & T) | { ok: false; error: string; code: string };

export async function prepareOrganization(
  userId: string,
  input: { tags?: unknown; folderId?: unknown }
): Promise<Prepared<{ tags?: string[]; folderId?: string | null }>> {
  const out: { tags?: string[]; folderId?: string | null } = {};
  if (input.tags !== undefined) {
    const t = normalizeTags(input.tags);
    if (!t.ok) return { ok: false, code: "INVALID_TAGS", error: t.error };
    out.tags = t.tags;
  }
  if (input.folderId !== undefined) {
    if (input.folderId === null || input.folderId === "") {
      out.folderId = null;
    } else {
      const id = await ownedFolderId(userId, input.folderId);
      // Same answer for "does not exist" and "belongs to someone else".
      if (!id) return { ok: false, code: "FOLDER_NOT_FOUND", error: "That folder does not exist." };
      out.folderId = id;
    }
  }
  return { ok: true, ...out };
}

export interface PreparedWallet {
  walletKind: WalletKind;
  /** Card kind keeps using the pre-existing field for backward compatibility. */
  encryptedCardDetails: string | null;
  encryptedWalletDetails: string | null;
}

export function prepareWallet(
  kindInput: unknown,
  details: unknown,
  opts: { lenient?: boolean } = {}
): Prepared<{ wallet: PreparedWallet }> {
  const kind: WalletKind = kindInput === undefined ? "card" : isWalletKind(kindInput) ? kindInput : ("" as WalletKind);
  if (!kind) return { ok: false, code: "INVALID_WALLET_KIND", error: "Unknown wallet record type." };
  const v = validateWalletDetails(kind, details, opts);
  if (!v.ok) return { ok: false, code: "INVALID_WALLET", error: v.error };
  return {
    ok: true,
    wallet: {
      walletKind: kind,
      encryptedCardDetails: kind === "card" ? encryptSecret(JSON.stringify(mapToCardDetails(v.details))) : null,
      encryptedWalletDetails: kind === "card" ? null : encryptSecret(JSON.stringify(v.details)),
    },
  };
}
