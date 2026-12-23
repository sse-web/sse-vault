import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { deleteFolder, updateFolder } from "@/lib/folders";
import { FOLDER_COLORS } from "@/lib/organize";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_CACHE = { "Cache-Control": "no-store" };

const patchSchema = z.object({ name: z.string().max(200).optional(), color: z.enum(FOLDER_COLORS).optional() }).strict();

/** PATCH /api/vault/folders/{id} { name?, color? }: rename / recolour. */
export async function PATCH(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await context.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || (parsed.data.name === undefined && parsed.data.color === undefined)) {
    return NextResponse.json({ error: "Invalid folder update.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }
  const r = await updateFolder(guard.session.userId, id, parsed.data);
  if (!r.ok) {
    const status = r.code === "NOT_FOUND" ? 404 : r.code === "DUPLICATE" ? 409 : 400;
    return NextResponse.json({ error: r.error, code: r.code }, { status, headers: NO_CACHE });
  }
  await logVaultActivity(guard.session.userId, "folder_change", "Renamed or recoloured a folder");
  return NextResponse.json({ ok: true, folder: r.folder }, { headers: NO_CACHE });
}

/**
 * DELETE /api/vault/folders/{id}
 * Entries inside are NEVER deleted: they are moved to "no folder" first.
 */
export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await context.params;
  const r = await deleteFolder(guard.session.userId, id);
  if (!r.ok) {
    return NextResponse.json({ error: "Folder not found.", code: "NOT_FOUND" }, { status: 404, headers: NO_CACHE });
  }
  await logVaultActivity(guard.session.userId, "folder_change", `Deleted a folder (${r.unfiledCount} entries kept, moved to "No folder")`);
  return NextResponse.json({ ok: true, unfiledCount: r.unfiledCount }, { headers: NO_CACHE });
}
