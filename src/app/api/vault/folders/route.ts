import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { createFolder, listFolders } from "@/lib/folders";
import { FOLDER_COLORS } from "@/lib/organize";
import { logVaultActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_CACHE = { "Cache-Control": "no-store" };

/** GET /api/vault/folders: the caller's folders with live entry counts. */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  try {
    return NextResponse.json({ ok: true, folders: await listFolders(guard.session.userId) }, { headers: NO_CACHE });
  } catch {
    return NextResponse.json({ error: "Could not load folders." }, { status: 503, headers: NO_CACHE });
  }
}

const createSchema = z.object({ name: z.string().max(200), color: z.enum(FOLDER_COLORS).optional() }).strict();

/** POST /api/vault/folders { name, color? } */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid folder.", code: "INVALID_INPUT" }, { status: 400, headers: NO_CACHE });
  }
  const r = await createFolder(guard.session.userId, parsed.data.name, parsed.data.color);
  if (!r.ok) {
    return NextResponse.json({ error: r.error, code: r.code }, { status: r.code === "DUPLICATE" ? 409 : 400, headers: NO_CACHE });
  }
  await logVaultActivity(guard.session.userId, "folder_change", "Created a folder");
  return NextResponse.json({ ok: true, folder: r.folder }, { status: 201, headers: NO_CACHE });
}
