/**
 * Folders and tags: normalisation and validation (pure).
 *
 * Tags and folder names are ORGANISATION METADATA, stored in plaintext like the
 * existing `category` and `label` fields so lists can be filtered cheaply.
 * Do not put secrets in them (the UI says so).
 */

export const MAX_TAGS_PER_ITEM = 10;
export const MAX_TAG_LENGTH = 30;
export const MAX_FOLDERS = 50;
export const MAX_FOLDER_NAME = 40;

export const FOLDER_COLORS = ["amber", "emerald", "cyan", "violet", "rose", "sky", "orange", "zinc"] as const;
export type FolderColor = (typeof FOLDER_COLORS)[number];

export function isFolderColor(v: unknown): v is FolderColor {
  return typeof v === "string" && (FOLDER_COLORS as readonly string[]).includes(v);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

export function normalizeTag(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .normalize("NFKC")
    .replace(CONTROL, "")
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_TAG_LENGTH);
}

export type TagsResult = { ok: true; tags: string[] } | { ok: false; error: string };

export function normalizeTags(input: unknown): TagsResult {
  if (input === undefined || input === null) return { ok: true, tags: [] };
  if (!Array.isArray(input)) return { ok: false, error: "Tags must be a list." };
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return { ok: false, error: "Tags must be text." };
    const t = normalizeTag(raw);
    if (!t) continue;
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > MAX_TAGS_PER_ITEM) {
    return { ok: false, error: `An entry can have at most ${MAX_TAGS_PER_ITEM} tags.` };
  }
  return { ok: true, tags: out };
}

export function normalizeFolderName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.normalize("NFKC").replace(CONTROL, "").replace(/\s+/g, " ").trim().slice(0, MAX_FOLDER_NAME);
}

/** Case-insensitive uniqueness key. */
export function folderNameKey(name: string): string {
  return normalizeFolderName(name).toLowerCase();
}

export interface FolderDTO {
  id: string;
  name: string;
  color: FolderColor;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}
