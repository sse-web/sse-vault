import { NextResponse } from "next/server";
import { ObjectId, type Document, type UpdateFilter } from "mongodb";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { ownedFolderId } from "@/lib/folders";
import { MAX_TAGS_PER_ITEM, normalizeTag } from "@/lib/organize";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bulkSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("trash"),
    ids: z.array(z.string()).min(1).max(200),
  }),
  z.object({
    action: z.literal("archive"),
    ids: z.array(z.string()).min(1).max(200),
  }),
  z.object({
    action: z.literal("unarchive"),
    ids: z.array(z.string()).min(1).max(200),
  }),
  z.object({
    action: z.literal("restore"),
    ids: z.array(z.string()).min(1).max(200),
  }),
  z.object({
    action: z.literal("move"),
    ids: z.array(z.string()).min(1).max(200),
    // null = "no folder"
    folderId: z.string().max(40).nullable(),
  }),
  z.object({
    action: z.literal("addTags"),
    ids: z.array(z.string()).min(1).max(200),
    tags: z.array(z.string().max(60)).min(1).max(MAX_TAGS_PER_ITEM),
  }),
  z.object({
    action: z.literal("removeTags"),
    ids: z.array(z.string()).min(1).max(200),
    tags: z.array(z.string().max(60)).min(1).max(MAX_TAGS_PER_ITEM),
  }),
  z.object({
    action: z.literal("category"),
    ids: z.array(z.string()).min(1).max(200),
    category: z.enum([
      "personal",
      "work",
      "dev",
      "gaming",
      "finance",
      "social",
      "other",
    ]),
  }),
]);

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const body = await req.json().catch(() => null);
  const parsed = bulkSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid bulk request." }, { status: 400 });
  }

  const oids = parsed.data.ids
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));
  if (oids.length === 0) {
    return NextResponse.json({ error: "No valid entry IDs selected." }, { status: 400 });
  }

  const { vaultItems } = await getVaultCollections();
  if (parsed.data.action === "trash") {
    const res = await vaultItems.updateMany(
      { _id: { $in: oids }, ownerUserId: ctx.userId },
      { $set: { deletedAt: new Date(), updatedAt: new Date() } }
    );
    return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
  }

  if (parsed.data.action === "archive" || parsed.data.action === "unarchive") {
    const archiving = parsed.data.action === "archive";
    const res = await vaultItems.updateMany(
      { _id: { $in: oids }, ownerUserId: ctx.userId },
      {
        $set: {
          archivedAt: archiving ? new Date() : null,
          updatedAt: new Date(),
        },
      }
    );
    return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
  }

  if (parsed.data.action === "move") {
    // The destination folder must belong to the caller; items are filtered by owner too.
    let target: string | null = null;
    if (parsed.data.folderId !== null) {
      target = await ownedFolderId(ctx.userId, parsed.data.folderId);
      if (!target) {
        return NextResponse.json({ error: "That folder does not exist.", code: "FOLDER_NOT_FOUND" }, { status: 400 });
      }
    }
    const res = await vaultItems.updateMany(
      { _id: { $in: oids }, ownerUserId: ctx.userId },
      { $set: { folderId: target, updatedAt: new Date() } }
    );
    return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
  }

  if (parsed.data.action === "addTags" || parsed.data.action === "removeTags") {
    const tags = Array.from(new Set(parsed.data.tags.map(normalizeTag).filter(Boolean)));
    if (tags.length === 0) {
      return NextResponse.json({ error: "Enter at least one valid tag." }, { status: 400 });
    }
    if (parsed.data.action === "removeTags") {
      // `vaultItems` is currently typed as Collection<Document>, so MongoDB's
      // generic PullOperator cannot infer that `tags` is a string[] field.
      // Keep the runtime update unchanged and narrow the cast to this update document.
      const update = {
        $pull: { tags: { $in: tags } },
        $set: { updatedAt: new Date() },
      } as unknown as UpdateFilter<Document>;
      const res = await vaultItems.updateMany(
        { _id: { $in: oids }, ownerUserId: ctx.userId },
        update
      );
      return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
    }
    // Add, but never exceed the per-entry limit: only entries with room are updated.
    const candidates = await vaultItems
      .find({ _id: { $in: oids }, ownerUserId: ctx.userId })
      .project({ tags: 1 })
      .toArray();
    let updated = 0;
    let skippedFull = 0;
    for (const doc of candidates) {
      const current: string[] = Array.isArray(doc.tags) ? (doc.tags as string[]) : [];
      const merged = Array.from(new Set([...current, ...tags]));
      if (merged.length > MAX_TAGS_PER_ITEM) {
        skippedFull += 1;
        continue;
      }
      await vaultItems.updateOne({ _id: doc._id, ownerUserId: ctx.userId }, { $set: { tags: merged, updatedAt: new Date() } });
      updated += 1;
    }
    return NextResponse.json({ ok: true, updatedCount: updated, skippedFull });
  }

  if (parsed.data.action === "restore") {
    // Used by "Undo" after a swipe-delete: bring items back out of the Trash.
    const res = await vaultItems.updateMany(
      { _id: { $in: oids }, ownerUserId: ctx.userId, deletedAt: { $ne: null } },
      { $set: { deletedAt: null, updatedAt: new Date() } }
    );
    return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
  }

  const res = await vaultItems.updateMany(
    { _id: { $in: oids }, ownerUserId: ctx.userId },
    { $set: { category: parsed.data.category, updatedAt: new Date() } }
  );
  return NextResponse.json({ ok: true, updatedCount: res.modifiedCount });
}
