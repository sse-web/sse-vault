import { z } from "zod";
import { BackupError } from "./backup-crypto";
import { normalizeFolderName, normalizeTags } from "./organize";
import { isWalletKind, validateWalletDetails } from "./wallet";

/**
 * Shared validation for vault imports (CSV/JSON import and .ssevault restore).
 * Kept out of the route file so the preview/verify/commit paths and the tests
 * all use exactly the same rules.
 */

export const importCodeSchema = z.union([
  z.string().trim().min(1).max(128),
  z.object({
    code: z.string().trim().min(1).max(128),
    used: z.boolean().optional().default(false),
  }),
]);

export const importCustomFieldSchema = z.object({
  id: z.string().trim().max(64).optional(),
  label: z.string().trim().max(80),
  value: z.string().max(2000),
  hidden: z.boolean().optional().default(false),
});

export const importCardDetailsSchema = z.object({
  cardholderName: z.string().trim().max(120).optional().default(""),
  cardNumber: z.string().trim().max(40).optional().default(""),
  expiry: z.string().trim().max(20).optional().default(""),
  cvv: z.string().trim().max(12).optional().default(""),
  billingZip: z.string().trim().max(24).optional().default(""),
});

export const IMPORT_CATEGORIES = [
  "personal",
  "work",
  "dev",
  "gaming",
  "finance",
  "social",
  "other",
] as const;

export const importEntrySchema = z.object({
  entryType: z.enum(["login", "note", "card"]).optional().default("login"),
  url: z.string().trim().max(300).optional().default(""),
  label: z.string().trim().max(80).optional().default(""),
  authType: z.enum(["password", "oauth"]).optional().default("password"),
  oauthProvider: z.string().trim().max(60).optional().default(""),
  oauthProviderDomain: z.string().trim().max(120).optional().default(""),
  category: z.enum(IMPORT_CATEGORIES).optional().default("personal"),
  hasPasskey: z.boolean().optional().default(false),
  email: z.string().trim().max(160).optional().default(""),
  username: z.string().trim().max(120).optional().default(""),
  password: z.string().max(512).optional().default(""),
  totpSecret: z.string().trim().max(512).optional().default(""),
  securityCodes: z.array(importCodeSchema).max(100).optional().default([]),
  customFields: z.array(importCustomFieldSchema).max(30).optional().default([]),
  cardDetails: importCardDetailsSchema.nullable().optional().default(null),
  notes: z.string().trim().max(5000).optional().default(""),
  noteFormat: z.enum(["plain", "markdown"]).optional().default("plain"),
  walletKind: z.enum(["card", "bank", "identity", "other"]).optional(),
  walletDetails: z.record(z.string(), z.string()).optional(),
  tags: z.array(z.string().max(60)).max(20).optional().default([]),
  folderName: z.string().max(80).optional().default(""),
  favorite: z.boolean().optional().default(false),
  archived: z.boolean().optional().default(false),
});

export type ImportEntry = z.infer<typeof importEntrySchema>;

export const importPayloadSchema = z.object({
  mode: z.enum(["preview", "commit"]).default("preview"),
  conflictStrategy: z.enum(["skip", "update", "duplicate"]).default("skip"),
  entries: z.array(importEntrySchema).min(1).max(500),
});

export const MAX_BACKUP_ENTRIES = 500;

type Rec = Record<string, unknown>;
const isRec = (x: unknown): x is Rec => Boolean(x && typeof x === "object" && !Array.isArray(x));
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/**
 * Convert one exported vault entry (VaultItemDTO shape, or older/lenient
 * shapes) to the import shape. This never drops data silently: fields that
 * exist in the backup but are unknown to the importer are ignored ONLY if they
 * are display metadata (ids, timestamps, masked values).
 */
export function mapBackupEntry(x: Rec): Rec {
  const codes = Array.isArray(x.securityCodes)
    ? (x.securityCodes as unknown[]).flatMap((sc): Array<string | { code: string; used: boolean }> => {
        if (typeof sc === "string") return [sc];
        if (isRec(sc) && typeof sc.code === "string" && sc.code.trim()) {
          return [{ code: sc.code, used: Boolean(sc.used) }];
        }
        // used/locked codes are exported without their value; nothing to restore
        return [];
      })
    : [];

  const category = IMPORT_CATEGORIES.includes(str(x.category) as (typeof IMPORT_CATEGORIES)[number])
    ? str(x.category)
    : "other";

  return {
    entryType: x.entryType === "note" || x.entryType === "card" ? x.entryType : "login",
    url: str(x.url) || (x.domainKey ? `https://${str(x.domainKey)}` : "https://secure-note.local"),
    label: str(x.label || x.appName),
    authType: x.authType === "oauth" ? "oauth" : "password",
    oauthProvider: str(x.oauthProvider),
    oauthProviderDomain: str(x.oauthProviderDomain),
    category,
    hasPasskey: Boolean(x.hasPasskey),
    email: str(x.email),
    username: str(x.username),
    password: str(x.password),
    totpSecret: str(x.totpSecret),
    securityCodes: codes,
    customFields: Array.isArray(x.customFields)
      ? (x.customFields as unknown[]).filter(isRec).map((f) => ({
          id: f.id === undefined ? undefined : str(f.id),
          label: str(f.label),
          value: str(f.value),
          hidden: Boolean(f.hidden),
        }))
      : [],
    cardDetails: isRec(x.cardDetails)
      ? {
          cardholderName: str(x.cardDetails.cardholderName),
          cardNumber: str(x.cardDetails.cardNumber),
          expiry: str(x.cardDetails.expiry),
          cvv: str(x.cardDetails.cvv),
          billingZip: str(x.cardDetails.billingZip),
        }
      : null,
    notes: str(x.notes),
    noteFormat: x.noteFormat === "markdown" ? "markdown" : "plain",
    walletKind: isWalletKind(x.walletKind) ? x.walletKind : undefined,
    walletDetails: isRec(x.walletDetails)
      ? Object.fromEntries(Object.entries(x.walletDetails).filter(([, v]) => typeof v === "string"))
      : undefined,
    tags: Array.isArray(x.tags) ? (x.tags as unknown[]).filter((t): t is string => typeof t === "string") : [],
    folderName: str(x.folderName),
    favorite: Boolean(x.favorite),
    archived: Boolean(x.archivedAt) || x.archived === true,
  };
}

export interface ValidatedBackupEntries {
  entries: ImportEntry[];
  /** Entries that were already undecryptable (locked) when the backup was made. */
  lockedAtExportCount: number;
  typeCounts: { login: number; note: number; card: number };
}

/**
 * All-or-nothing validation of every entry in a backup. If a single entry is
 * invalid the whole restore is rejected (no partial/malformed imports). Error
 * details name the entry number and field only, never field values.
 */
export function validateBackupEntries(rawEntries: unknown[]): ValidatedBackupEntries {
  if (rawEntries.length > MAX_BACKUP_ENTRIES) {
    throw new BackupError(
      "BACKUP_ENTRIES_INVALID",
      `A backup can restore at most ${MAX_BACKUP_ENTRIES} entries at once (this one has ${rawEntries.length}).`
    );
  }
  const problems: string[] = [];
  const entries: ImportEntry[] = [];
  let lockedAtExportCount = 0;
  const typeCounts = { login: 0, note: 0, card: 0 };

  rawEntries.forEach((raw, i) => {
    if (!isRec(raw)) {
      problems.push(`Entry ${i + 1}: not an object`);
      return;
    }
    if (raw.decryptionStatus === "locked") lockedAtExportCount += 1;
    const parsed = importEntrySchema.safeParse(mapBackupEntry(raw));
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first?.path?.length ? first.path.join(".") : "entry";
      problems.push(`Entry ${i + 1}: invalid "${where}"`);
      return;
    }
    const entry = parsed.data;
    // Organisation + wallet data is validated HERE (before anything is written)
    // so a bad entry rejects the whole backup instead of failing mid-restore.
    const tags = normalizeTags(entry.tags);
    if (!tags.ok) {
      problems.push(`Entry ${i + 1}: invalid "tags"`);
      return;
    }
    entry.tags = tags.tags;
    entry.folderName = normalizeFolderName(entry.folderName);
    if (entry.entryType === "card" && entry.walletDetails && Object.keys(entry.walletDetails).length > 0) {
      const w = validateWalletDetails(entry.walletKind ?? "card", entry.walletDetails, { lenient: true });
      if (!w.ok) {
        problems.push(`Entry ${i + 1}: invalid "walletDetails"`);
        return;
      }
      entry.walletDetails = w.details;
    }
    entries.push(entry);
    typeCounts[entry.entryType] += 1;
  });

  if (problems.length > 0) {
    const shown = problems.slice(0, 10);
    if (problems.length > shown.length) shown.push(`…and ${problems.length - shown.length} more`);
    throw new BackupError(
      "BACKUP_ENTRIES_INVALID",
      `${problems.length} of ${rawEntries.length} entries in this backup are invalid.`,
      shown
    );
  }
  return { entries, lockedAtExportCount, typeCounts };
}
