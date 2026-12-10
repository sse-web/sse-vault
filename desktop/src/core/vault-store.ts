import type { CopyField, ListItem, SecretField, VaultItem } from "./types";
import { searchItems } from "./search";
import { totpCode } from "./totp";

/** Redacts a full vault item down to what the renderer may hold in lists. */
export function toListItem(i: VaultItem): ListItem {
  return {
    id: i.id,
    entryType: i.entryType,
    label: i.label || i.appName,
    appName: i.appName,
    domainKey: i.domainKey,
    url: i.url,
    username: i.username ?? null,
    email: i.email ?? null,
    favorite: Boolean(i.favorite),
    archived: Boolean(i.archivedAt),
    category: i.category,
    tags: i.tags ?? [],
    folderId: i.folderId ?? null,
    authType: i.authType,
    oauthProvider: i.oauthProvider ?? null,
    hasPassword: Boolean(i.password),
    hasTotp: Boolean(i.totpSecret),
    hasNotes: Boolean(i.notes),
    hasPasskey: Boolean(i.hasPasskey),
    walletSummary: i.walletSummary ?? null,
    customFields: (i.customFields ?? []).map((f) => ({ id: f.id, label: f.label, hidden: f.hidden, value: f.hidden ? null : f.value })),
    updatedAt: i.updatedAt,
  };
}

/**
 * The decrypted vault, held ONLY in the main process's memory while unlocked.
 * The renderer gets redacted ListItems; secrets are released one field at a time on explicit user action
 * (reveal, copy) and the whole store is wiped on lock / sign-out.
 */
export class VaultStore {
  private items = new Map<string, VaultItem>();

  replaceAll(items: VaultItem[]) {
    this.items = new Map(items.filter((i) => !i.deletedAt).map((i) => [i.id, i]));
  }
  upsert(item: VaultItem) {
    if (item.deletedAt) this.items.delete(item.id);
    else this.items.set(item.id, item);
  }
  remove(id: string) {
    this.items.delete(id);
  }
  clear() {
    this.items.clear();
  }
  get size() {
    return this.items.size;
  }
  raw(id: string): VaultItem | undefined {
    return this.items.get(id);
  }

  list(query = "", opts: { includeArchived?: boolean } = {}): ListItem[] {
    const all = [...this.items.values()].filter((i) => (opts.includeArchived ? true : !i.archivedAt)).map(toListItem);
    return searchItems(all, query);
  }

  get(id: string): ListItem | null {
    const i = this.items.get(id);
    return i ? toListItem(i) : null;
  }

  /** The secret text for a field, or null if it does not exist. */
  secret(id: string, field: CopyField, nowMs = Date.now()): string | null {
    const i = this.items.get(id);
    if (!i) return null;
    switch (field) {
      case "password":
        return i.password || null;
      case "notes":
        return i.notes || null;
      case "username":
        return i.username || null;
      case "email":
        return i.email || null;
      case "url":
        return i.url || null;
      case "totp":
        return i.totpSecret ? totpCode(i.totpSecret, nowMs)?.code ?? null : null;
      default: {
        const m = /^custom:(\d+)$/.exec(field);
        if (!m) return null;
        return i.customFields?.[Number(m[1])]?.value ?? null;
      }
    }
  }

  totp(id: string, nowMs = Date.now()) {
    const i = this.items.get(id);
    return i?.totpSecret ? totpCode(i.totpSecret, nowMs) : null;
  }
}

export const isSecretField = (f: CopyField): f is SecretField =>
  f === "password" || f === "totp" || f === "notes" || f.startsWith("custom:");
