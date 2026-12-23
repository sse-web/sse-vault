import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUnlockedVaultSession } from "@/lib/vault-pin";
import { getVaultCollections } from "@/lib/mongodb";
import {
  encryptSecret,
  generateCodeId,
  getActiveKeyHex,
  getKeyFingerprint,
  shouldStoreHexcodeInDb,
} from "@/lib/crypto";
import {
  detectVaultCategory,
  extractDomainKey,
  getAppNameForDomain,
  isUrlAllowedForDomain,
  normalizeWebsiteUrl,
} from "@/lib/domain";
import { serializeVaultDoc, wantsMaskedWallet } from "@/lib/vault-serializer";
import { prepareOrganization, prepareWallet } from "@/lib/vault-fields";
import { logVaultActivity } from "@/lib/activity";
import { resolveOAuthProviderDomain } from "@/lib/oauth-links";
import type { StoredSecurityCode } from "@/lib/vault-types";
import { CLIENT_REQUEST_ID_PATTERN, ensureSyncIndexes, isDuplicateKeyError } from "@/lib/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_CACHE = { "Cache-Control": "no-store" };
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const customFieldSchema = z.object({
  id: z.string().trim().max(64).optional(),
  label: z.string().trim().max(80),
  value: z.string().max(2000),
  hidden: z.boolean().optional().default(false),
});

const cardDetailsSchema = z.object({
  cardholderName: z.string().trim().max(120).optional().default(""),
  cardNumber: z.string().trim().max(40).optional().default(""),
  expiry: z.string().trim().max(20).optional().default(""),
  cvv: z.string().trim().max(12).optional().default(""),
  billingZip: z.string().trim().max(24).optional().default(""),
});

const createItemSchema = z.object({
  entryType: z.enum(["login", "note", "card"]).optional().default("login"),
  label: z.string().trim().max(80).optional().default(""),
  url: z.string().trim().max(300).optional().default(""),
  expectedDomain: z.string().trim().max(120).optional(),
  authType: z.enum(["password", "oauth"]).optional().default("password"),
  oauthProvider: z.string().trim().max(60).optional().default(""),
  oauthProviderDomain: z.string().trim().max(120).optional().default(""),
  oauthLinkedItemId: z.string().trim().max(64).optional().default(""),
  category: z
    .enum(["personal", "work", "dev", "gaming", "finance", "social", "other"])
    .optional(),
  categoryAuto: z.boolean().optional().default(false),
  hasPasskey: z.boolean().optional().default(false),
  email: z.string().trim().max(160).optional().default(""),
  username: z.string().trim().max(120).optional().default(""),
  password: z.string().max(512).optional().default(""),
  totpSecret: z.string().trim().max(512).optional().default(""),
  securityCodes: z
    .array(z.string().trim().min(1).max(128))
    .max(100)
    .optional()
    .default([]),
  customFields: z.array(customFieldSchema).max(30).optional().default([]),
  cardDetails: cardDetailsSchema.nullable().optional().default(null),
  notes: z.string().trim().max(5000).optional().default(""),
  noteFormat: z.enum(["plain", "markdown"]).optional().default("plain"),
  walletKind: z.enum(["card", "bank", "identity", "other"]).optional(),
  walletDetails: z.record(z.string(), z.unknown()).optional(),
  tags: z.array(z.string().max(60)).max(20).optional(),
  folderId: z.string().max(40).nullable().optional(),
  favorite: z.boolean().optional().default(false),
  /** Phase 4: idempotency token; a retry of the same create returns the existing entry. */
  clientRequestId: z.string().regex(CLIENT_REQUEST_ID_PATTERN).optional(),
});

export async function GET(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const { searchParams } = new URL(req.url);
  const domainFilter = (searchParams.get("domain") || "").trim().toLowerCase();

  const { vaultItems, vaultPinConfigs } = await getVaultCollections();
  const cutoff = new Date(Date.now() - TRASH_TTL_MS);
  await vaultItems
    .deleteMany({ ownerUserId: ctx.userId, deletedAt: { $lte: cutoff } })
    .catch(() => {});

  let docs = await vaultItems
    .find({
      ownerUserId: ctx.userId,
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    })
    .sort({ favorite: -1, updatedAt: -1 })
    .toArray();

  // Auto-segregate all existing registered data once (non-destructive: upgrades default personal/other items)
  try {
    const pinCfg = await vaultPinConfigs.findOne({ ownerUserId: ctx.userId });
    if (pinCfg && Number(pinCfg.autoCategorizedVersion || 0) < 1) {
      let changedAny = false;
      for (const doc of docs) {
        const curCat = String(doc.category || "personal");
        if (curCat !== "personal" && curCat !== "other") continue;
        const et =
          doc.entryType === "note" || doc.entryType === "card"
            ? doc.entryType
            : "login";
        const detected = detectVaultCategory(
          String(doc.domainKey || doc.url || ""),
          typeof doc.appName === "string" ? doc.appName : "",
          typeof doc.label === "string" ? doc.label : "",
          et
        );
        if (detected !== curCat) {
          await vaultItems.updateOne(
            { _id: doc._id },
            { $set: { category: detected } }
          );
          doc.category = detected;
          changedAny = true;
        }
      }
      await vaultPinConfigs.updateOne(
        { ownerUserId: ctx.userId },
        { $set: { autoCategorizedVersion: 1 } }
      );
      if (changedAny) {
        docs = await vaultItems
          .find({
            ownerUserId: ctx.userId,
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
          })
          .sort({ favorite: -1, updatedAt: -1 })
          .toArray();
      }
    }
  } catch {
    /* non-fatal */
  }

  const maskWallet = wantsMaskedWallet(req);
  let items = docs.map((d) => serializeVaultDoc(d, { maskWallet }));
  if (domainFilter) {
    const normalizedFilter = extractDomainKey(domainFilter) || domainFilter;
    items = items.filter((item) => item.domainKey === normalizedFilter);
  }

  return NextResponse.json(
    {
      items,
      activeKeyFingerprint: getKeyFingerprint(),
      storesHexcodeInDb: shouldStoreHexcodeInDb(),
    },
    { status: 200, headers: NO_CACHE }
  );
}

export async function POST(req: Request) {
  const guard = await requireUnlockedVaultSession(req);
  if (!guard.ok) return guard.response;
  const ctx = guard.session;

  const body = await req.json().catch(() => null);
  const parsed = createItemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid vault item." },
      { status: 400, headers: NO_CACHE }
    );
  }

  const d = parsed.data;
  const entryType = d.entryType;

  let cleanUrl = "";
  let domainKey = "";
  let appName = "";

  if (entryType === "note") {
    cleanUrl = d.url ? normalizeWebsiteUrl(d.url) : "https://secure-note.local";
    domainKey = d.url
      ? extractDomainKey(cleanUrl) || "secure-note.local"
      : "secure-note.local";
    appName = getAppNameForDomain(domainKey);
  } else if (entryType === "card") {
    cleanUrl = d.url ? normalizeWebsiteUrl(d.url) : "https://payment-cards.local";
    domainKey = d.url
      ? extractDomainKey(cleanUrl) || "payment-cards.local"
      : "payment-cards.local";
    appName = getAppNameForDomain(domainKey);
  } else {
    if (!d.url.trim()) {
      return NextResponse.json(
        { error: "Website URL is required." },
        { status: 400, headers: NO_CACHE }
      );
    }
    cleanUrl = normalizeWebsiteUrl(d.url);
    domainKey = extractDomainKey(cleanUrl);
    if (!domainKey) {
      return NextResponse.json(
        { error: "Please enter a valid website URL (e.g. github.com)." },
        { status: 400, headers: NO_CACHE }
      );
    }
    if (d.expectedDomain && !isUrlAllowedForDomain(cleanUrl, d.expectedDomain)) {
      const targetApp = getAppNameForDomain(d.expectedDomain);
      return NextResponse.json(
        {
          error: `Only ${d.expectedDomain} URLs can be added inside ${targetApp}.`,
        },
        { status: 400, headers: NO_CACHE }
      );
    }
    appName = getAppNameForDomain(domainKey);
  }

  if (entryType === "login" && d.authType === "oauth" && !d.email.trim()) {
    return NextResponse.json(
      { error: "Please enter the email address used for OAuth sign-in." },
      { status: 400, headers: NO_CACHE }
    );
  }

  const activeHex = getActiveKeyHex();
  const storeHex = shouldStoreHexcodeInDb();
  const keyFingerprint = getKeyFingerprint(activeHex);

  const uniqueCodes = Array.from(
    new Set(d.securityCodes.map((c) => c.trim()).filter(Boolean))
  );

  const storedCodes: StoredSecurityCode[] = uniqueCodes.map((raw) => ({
    id: generateCodeId(),
    encryptedCode: encryptSecret(raw),
    length: raw.length,
    used: false,
    usedAt: null,
  }));

  const cleanedCustomFields = d.customFields
    .filter((f) => f.label.trim() || f.value.trim())
    .map((f) => ({
      id: f.id || generateCodeId(),
      label: f.label.trim() || "Field",
      value: f.value,
      hidden: Boolean(f.hidden),
    }));

  const isOAuth = entryType === "login" && d.authType === "oauth";

  // Phase 3 fields: all validated server-side.
  const org = await prepareOrganization(ctx.userId, { tags: d.tags, folderId: d.folderId });
  if (!org.ok) {
    return NextResponse.json({ error: org.error, code: org.code }, { status: 400, headers: NO_CACHE });
  }
  if (entryType !== "card" && (d.walletKind || d.walletDetails)) {
    return NextResponse.json(
      { error: "Wallet details can only be set on wallet records.", code: "INVALID_WALLET" },
      { status: 400, headers: NO_CACHE }
    );
  }
  let wallet: ReturnType<typeof prepareWallet> | null = null;
  if (entryType === "card" && d.walletDetails) {
    wallet = prepareWallet(d.walletKind, d.walletDetails);
    if (!wallet.ok) {
      return NextResponse.json({ error: wallet.error, code: wallet.code }, { status: 400, headers: NO_CACHE });
    }
  }

  const now = new Date();
  const doc: Record<string, unknown> = {
    ownerUserId: ctx.userId,
    entryType,
    domainKey,
    appName,
    label: d.label.trim() || appName,
    url: cleanUrl,
    authType: isOAuth ? "oauth" : "password",
    oauthProvider: isOAuth ? d.oauthProvider.trim() || "Google" : null,
    oauthProviderDomain: isOAuth
      ? d.oauthProviderDomain.trim().toLowerCase() ||
        resolveOAuthProviderDomain({
          oauthProvider: d.oauthProvider.trim() || "Google",
          oauthProviderDomain: null,
        }) ||
        null
      : null,
    oauthLinkedItemId:
      isOAuth && d.oauthLinkedItemId.trim()
        ? d.oauthLinkedItemId.trim()
        : null,
    category:
      !d.category || d.categoryAuto
        ? detectVaultCategory(domainKey, appName, d.label, entryType)
        : d.category,
    hasPasskey: entryType === "login" ? d.hasPasskey : false,
    email: d.email.trim() || null,
    username: isOAuth || entryType !== "login" ? null : d.username.trim() || null,
    encryptedPassword:
      isOAuth || entryType !== "login"
        ? null
        : d.password
          ? encryptSecret(d.password)
          : null,
    encryptedTotpSecret: d.totpSecret.trim()
      ? encryptSecret(d.totpSecret.trim())
      : null,
    securityCodes: storedCodes,
    encryptedCustomFields:
      cleanedCustomFields.length > 0
        ? encryptSecret(JSON.stringify(cleanedCustomFields))
        : null,
    encryptedCardDetails:
      wallet && wallet.ok
        ? wallet.wallet.encryptedCardDetails
        : entryType === "card" && d.cardDetails
          ? encryptSecret(JSON.stringify(d.cardDetails))
          : null,
    walletKind: entryType === "card" ? (wallet && wallet.ok ? wallet.wallet.walletKind : "card") : null,
    encryptedWalletDetails: wallet && wallet.ok ? wallet.wallet.encryptedWalletDetails : null,
    tags: org.tags ?? [],
    folderId: org.folderId ?? null,
    noteFormat: entryType === "note" ? d.noteFormat : "plain",
    passwordHistory: [],
    encryptedNotes: d.notes.trim() ? encryptSecret(d.notes.trim()) : null,
    favorite: d.favorite,
    keyFingerprint,
    hexcode: storeHex ? activeHex : null,
    deletedAt: null,
    ...(d.clientRequestId ? { clientRequestId: d.clientRequestId } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const { vaultItems } = await getVaultCollections();

  // Phase 4: idempotent create. A retried request (same clientRequestId) returns the entry
  // that already exists instead of inserting a duplicate.
  const replayExisting = async () => {
    const prior = await vaultItems.findOne({ ownerUserId: ctx.userId, clientRequestId: d.clientRequestId });
    if (!prior) return null;
    return NextResponse.json(
      {
        ok: true,
        deduplicated: true,
        addedToExistingGroup: false,
        item: serializeVaultDoc(prior, { maskWallet: wantsMaskedWallet(req) }),
      },
      { status: 200, headers: NO_CACHE }
    );
  };
  if (d.clientRequestId) {
    await ensureSyncIndexes(vaultItems);
    const replay = await replayExisting();
    if (replay) return replay;
  }

  const existingGroupCount = await vaultItems.countDocuments({
    ownerUserId: ctx.userId,
    domainKey,
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  });

  let inserted;
  try {
    inserted = await vaultItems.insertOne(doc);
  } catch (e) {
    // Two concurrent retries: the unique index rejected the second one.
    if (d.clientRequestId && isDuplicateKeyError(e)) {
      const replay = await replayExisting();
      if (replay) return replay;
    }
    throw e;
  }
  const created = await vaultItems.findOne({ _id: inserted.insertedId });
  if (entryType === "card") {
    await logVaultActivity(ctx.userId, "wallet_change", "Added a wallet record");
  }

  return NextResponse.json(
    {
      ok: true,
      addedToExistingGroup: existingGroupCount > 0,
      item: created ? serializeVaultDoc(created, { maskWallet: wantsMaskedWallet(req) }) : null,
    },
    { status: 201, headers: NO_CACHE }
  );
}
