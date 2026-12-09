/**
 * Folder storage. Every query is scoped by `ownerUserId`; a folder id from a
 * request is never trusted without an ownership lookup.
 *
 * Deleting a folder NEVER deletes entries: they are moved to "no folder"
 * (`folderId: null`) first. There is deliberately no option to delete the
 * contents along with the folder.
 */

import { ObjectId, type Collection, type Document } from "mongodb";
import {
  FOLDER_COLORS,
  MAX_FOLDERS,
  folderNameKey,
  isFolderColor,
  normalizeFolderName,
  type FolderColor,
  type FolderDTO,
} from "./organize";

type Col = Collection<Document>;
let override: { folders: Col; items: Col } | null = null;
let indexReady: Promise<void> | null = null;

export function __setFolderCollectionsForTests(c: { folders: Col; items: Col } | null) {
  override = c;
  indexReady = null;
}

async function cols() {
  if (override) return override;
  const { getVaultCollections } = await import("./mongodb");
  const c = await getVaultCollections();
  return { folders: c.vaultFolders, items: c.vaultItems };
}

async function ensureIndexes(c: { folders: Col; items: Col }) {
  if (!indexReady) {
    indexReady = (async () => {
      try {
        await c.folders.createIndex({ ownerUserId: 1, nameKey: 1 }, { name: "vault_folders_owner_name_unique", unique: true });
        await c.items.createIndex({ ownerUserId: 1, folderId: 1 }, { name: "vault_items_owner_folder" });
        await c.items.createIndex({ ownerUserId: 1, tags: 1 }, { name: "vault_items_owner_tags" });
      } catch {
        indexReady = null;
      }
    })();
  }
  await indexReady;
}

function toDto(d: Document, count: number): FolderDTO {
  return {
    id: String(d._id),
    name: String(d.name),
    color: isFolderColor(d.color) ? d.color : "amber",
    itemCount: count,
    createdAt: new Date(d.createdAt).toISOString(),
    updatedAt: new Date(d.updatedAt).toISOString(),
  };
}

export function isValidFolderId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
}

/** Returns the folder id if it exists AND belongs to the user, else null. */
export async function ownedFolderId(userId: string, folderId: unknown): Promise<string | null> {
  if (!isValidFolderId(folderId)) return null;
  const c = await cols();
  const doc = await c.folders.findOne({ _id: new ObjectId(folderId), ownerUserId: userId });
  return doc ? folderId : null;
}

async function countsFor(userId: string): Promise<Map<string, number>> {
  const c = await cols();
  const rows = await c.items
    .aggregate([
      { $match: { ownerUserId: userId, folderId: { $type: "string" }, $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] } },
      { $group: { _id: "$folderId", n: { $sum: 1 } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), Number(r.n)]));
}

export async function listFolders(userId: string): Promise<FolderDTO[]> {
  const c = await cols();
  await ensureIndexes(c);
  const [docs, counts] = await Promise.all([
    c.folders.find({ ownerUserId: userId }).sort({ nameKey: 1 }).limit(MAX_FOLDERS).toArray(),
    countsFor(userId),
  ]);
  return (docs as Document[]).map((d) => toDto(d, counts.get(String(d._id)) ?? 0));
}

export type FolderResult =
  | { ok: true; folder: FolderDTO }
  | { ok: false; code: "INVALID_NAME" | "DUPLICATE" | "LIMIT" | "NOT_FOUND"; error: string };

export async function createFolder(userId: string, rawName: unknown, rawColor?: unknown, now = new Date()): Promise<FolderResult> {
  const name = normalizeFolderName(rawName);
  if (!name) return { ok: false, code: "INVALID_NAME", error: "Give the folder a name." };
  const color: FolderColor = isFolderColor(rawColor) ? rawColor : FOLDER_COLORS[0];
  const c = await cols();
  await ensureIndexes(c);
  const existing = await c.folders.find({ ownerUserId: userId }).limit(MAX_FOLDERS + 1).toArray();
  if (existing.length >= MAX_FOLDERS) {
    return { ok: false, code: "LIMIT", error: `You can have at most ${MAX_FOLDERS} folders.` };
  }
  try {
    const res = await c.folders.insertOne({ ownerUserId: userId, name, nameKey: folderNameKey(name), color, createdAt: now, updatedAt: now });
    return { ok: true, folder: toDto({ _id: res.insertedId, name, color, createdAt: now, updatedAt: now }, 0) };
  } catch (err) {
    if ((err as { code?: number }).code === 11000 || (err as Error).message === "dup") {
      return { ok: false, code: "DUPLICATE", error: "A folder with that name already exists." };
    }
    throw err;
  }
}

export async function updateFolder(
  userId: string,
  id: string,
  patch: { name?: unknown; color?: unknown },
  now = new Date()
): Promise<FolderResult> {
  if (!isValidFolderId(id)) return { ok: false, code: "NOT_FOUND", error: "Folder not found." };
  const c = await cols();
  const set: Record<string, unknown> = { updatedAt: now };
  if (patch.name !== undefined) {
    const name = normalizeFolderName(patch.name);
    if (!name) return { ok: false, code: "INVALID_NAME", error: "Give the folder a name." };
    set.name = name;
    set.nameKey = folderNameKey(name);
  }
  if (patch.color !== undefined) {
    if (!isFolderColor(patch.color)) return { ok: false, code: "INVALID_NAME", error: "Unknown colour." };
    set.color = patch.color;
  }
  try {
    const res = await c.folders.updateOne({ _id: new ObjectId(id), ownerUserId: userId }, { $set: set });
    if (!res.matchedCount) return { ok: false, code: "NOT_FOUND", error: "Folder not found." };
  } catch (err) {
    if ((err as { code?: number }).code === 11000 || (err as Error).message === "dup") {
      return { ok: false, code: "DUPLICATE", error: "A folder with that name already exists." };
    }
    throw err;
  }
  const doc = await c.folders.findOne({ _id: new ObjectId(id), ownerUserId: userId });
  if (!doc) return { ok: false, code: "NOT_FOUND", error: "Folder not found." };
  const counts = await countsFor(userId);
  return { ok: true, folder: toDto(doc, counts.get(id) ?? 0) };
}

/** Moves every entry out of the folder, THEN removes the (now empty) folder. */
export async function deleteFolder(
  userId: string,
  id: string
): Promise<{ ok: true; unfiledCount: number } | { ok: false; code: "NOT_FOUND" }> {
  if (!isValidFolderId(id)) return { ok: false, code: "NOT_FOUND" };
  const c = await cols();
  const oid = new ObjectId(id);
  const doc = await c.folders.findOne({ _id: oid, ownerUserId: userId });
  if (!doc) return { ok: false, code: "NOT_FOUND" };
  // Trashed entries keep their folder too, so unfile them all (not only live ones).
  const res = await c.items.updateMany({ ownerUserId: userId, folderId: id }, { $set: { folderId: null } });
  await c.folders.deleteOne({ _id: oid, ownerUserId: userId });
  return { ok: true, unfiledCount: res.modifiedCount ?? 0 };
}

/** Distinct tags with counts (live entries only). */
export async function listTags(userId: string): Promise<Array<{ tag: string; count: number }>> {
  const c = await cols();
  const rows = await c.items
    .aggregate([
      { $match: { ownerUserId: userId, tags: { $exists: true, $ne: [] }, $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] } },
      { $unwind: "$tags" },
      { $group: { _id: "$tags", n: { $sum: 1 } } },
      { $sort: { n: -1, _id: 1 } },
      { $limit: 200 },
    ])
    .toArray();
  return rows.map((r) => ({ tag: String(r._id), count: Number(r.n) }));
}
