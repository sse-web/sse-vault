import crypto from "crypto";
import { NextResponse } from "next/server";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import { serializeVaultDoc } from "@/lib/vault-serializer";
import type { StoredBreachSummaryDTO } from "@/lib/device-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };
/** Re-use the last result instead of hammering HIBP if checked very recently. */
const COOLDOWN_MS = 30_000;
const HIBP_TIMEOUT_MS = 8_000;

function readStored(doc: Record<string, unknown> | null): StoredBreachSummaryDTO | null {
  const raw = doc?.lastBreachCheck as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  const checkedAt = raw.checkedAt ? new Date(raw.checkedAt as string | Date) : null;
  if (!checkedAt || Number.isNaN(checkedAt.getTime())) return null;
  const compromised = Array.isArray(raw.compromised)
    ? (raw.compromised as Array<Record<string, unknown>>)
        .filter((c) => typeof c?.id === "string" && Number.isFinite(Number(c.count)))
        .map((c) => ({ id: String(c.id), count: Number(c.count) }))
    : [];
  return {
    checkedAt: checkedAt.toISOString(),
    checkedCount: Number(raw.checkedCount || 0),
    compromised,
    uncheckedCount: Number(raw.uncheckedCount || 0),
    status: raw.status === "partial" ? "partial" : "complete",
  };
}

/** GET: the last stored breach-check summary (no network call, no passwords). */
export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const { vaultPinConfigs } = await getVaultCollections();
  const cfg = await vaultPinConfigs.findOne({ ownerUserId: guard.session.userId });
  return NextResponse.json(
    { ok: true, last: readStored(cfg as Record<string, unknown> | null) },
    { headers: NO_CACHE }
  );
}

/**
 * POST: runs a HIBP k-anonymity check. Only the first 5 hex chars of each
 * SHA-1 are sent to HIBP; plaintext passwords and full hashes never leave the
 * server. A request that fails is reported as UNCHECKED, never as "safe".
 */
export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const { vaultItems, vaultPinConfigs } = await getVaultCollections();

  const cfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
  const previous = readStored(cfg as Record<string, unknown> | null);
  if (previous && Date.now() - new Date(previous.checkedAt).getTime() < COOLDOWN_MS) {
    return NextResponse.json(
      { ok: true, cached: true, ...previous },
      { headers: NO_CACHE }
    );
  }

  const docs = await vaultItems
    .find({
      ownerUserId: ctx.userId,
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    })
    .toArray();

  const items = docs.map(serializeVaultDoc);
  const passwordEntries = items.filter(
    (i) => i.entryType === "login" && i.authType === "password" && i.password
  );

  const prefixMap = new Map<string, Array<{ id: string; suffix: string }>>();
  for (const item of passwordEntries) {
    const sha1 = crypto
      .createHash("sha1")
      .update(item.password!, "utf8")
      .digest("hex")
      .toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    const bucket = prefixMap.get(prefix) || [];
    bucket.push({ id: item.id, suffix });
    prefixMap.set(prefix, bucket);
  }

  const compromised: Array<{ id: string; count: number }> = [];
  const uncheckedIds = new Set<string>();
  const prefixes = Array.from(prefixMap.entries());

  for (let i = 0; i < prefixes.length; i += 8) {
    const batch = prefixes.slice(i, i + 8);
    await Promise.all(
      batch.map(async ([prefix, entries]) => {
        try {
          const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
            headers: {
              "Add-Padding": "true",
              "User-Agent": "SSE-Vault-BreachCheck",
            },
            cache: "no-store",
            signal: AbortSignal.timeout(HIBP_TIMEOUT_MS),
          });
          if (!res.ok) {
            entries.forEach((e) => uncheckedIds.add(e.id));
            return;
          }
          const text = await res.text();
          const counts = new Map<string, number>();
          for (const line of text.split(/\r?\n/)) {
            const [suf, cnt] = line.split(":");
            if (suf && cnt) {
              const n = Number.parseInt(cnt.trim(), 10);
              if (n > 0) counts.set(suf.trim().toUpperCase(), n);
            }
          }
          for (const e of entries) {
            const hits = counts.get(e.suffix);
            if (hits && hits > 0) compromised.push({ id: e.id, count: hits });
          }
        } catch {
          entries.forEach((e) => uncheckedIds.add(e.id));
        }
      })
    );
  }

  const checkedAt = new Date();
  const summary: StoredBreachSummaryDTO = {
    checkedAt: checkedAt.toISOString(),
    checkedCount: passwordEntries.length - uncheckedIds.size,
    compromised,
    uncheckedCount: uncheckedIds.size,
    status: uncheckedIds.size > 0 ? "partial" : "complete",
  };

  // Persist ONLY ids/counts/timestamps: no passwords, no hashes.
  try {
    await vaultPinConfigs.updateOne(
      { ownerUserId: ctx.userId },
      { $set: { lastBreachCheck: { ...summary, checkedAt } } }
    );
  } catch {
    /* non-fatal */
  }

  return NextResponse.json({ ok: true, ...summary }, { headers: NO_CACHE });
}
