import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeCollection } from "./helpers";
import {
  WALLET_SPECS, buildWalletSummary, cardDetailsToMap, detectCardBrand, last4, mapToCardDetails, maskKeepLast, sensitiveKeys, validateWalletDetails,
} from "../src/lib/wallet";
import { MAX_TAGS_PER_ITEM, folderNameKey, normalizeFolderName, normalizeTag, normalizeTags } from "../src/lib/organize";
import { markdownToPlain, parseInline, parseMarkdownLite } from "../src/lib/markdown-lite";
import {
  __setShareCollectionsForTests, accessShare, buildSharePayload, createShare, createShareSchema, decryptSharePayload,
  encryptSharePayload, getPublicMeta, isValidShareId, listShareEvents, listShares, newShareId, revokeShare,
} from "../src/lib/share-service";

/* --------------------------------- wallet --------------------------------- */
test("wallet validation: strict keys, required fields, patterns, lengths", () => {
  assert.equal(validateWalletDetails("bank", { bankName: "HDFC", accountNumber: "1234567890" }).ok, true);
  const unknown = validateWalletDetails("bank", { bankName: "X", onlineBankingPassword: "hunter2" });
  assert.equal(unknown.ok, false);
  assert.match((unknown as { error: string }).error, /Unknown field/);
  assert.equal(validateWalletDetails("bank", { accountNumber: "123" }).ok, false, "bankName required");
  assert.equal(validateWalletDetails("bank", { bankName: "X", iban: "<script>" }).ok, false);
  assert.equal(validateWalletDetails("bank", { bankName: "X", swiftBic: "ABC" }).ok, false);
  assert.equal(validateWalletDetails("identity", { documentType: "passport", documentNumber: "P1234567" }).ok, true);
  assert.equal(validateWalletDetails("identity", { documentType: "selfie" }).ok, false);
  assert.equal(validateWalletDetails("card", { cardNumber: "4111 1111 1111 1111", expiry: "12/30" }).ok, true);
  assert.equal(validateWalletDetails("card", { cardNumber: "abcd" }).ok, false);
  assert.equal(validateWalletDetails("card", { cardNumber: "4".repeat(30) }).ok, false);
  assert.equal(validateWalletDetails("other", { provider: "Acme Insurance", referenceNumber: "POL-123/45" }).ok, true);
  assert.equal(validateWalletDetails("other", "nope").ok, false);
  assert.equal(validateWalletDetails("other", { provider: 5 }).ok, false);
  const clean = validateWalletDetails("other", { provider: "  Acme\u0000  ", secret: "" });
  assert.deepEqual(clean.ok && clean.details, { provider: "Acme" });
});

test("wallet summaries never contain full numbers, CVV, expiry or holder names", () => {
  const card = { cardholderName: "Jane Q Public", cardNumber: "4111 1111 1111 4242", expiry: "12/30", cvv: "987", billingZip: "94105" };
  const s = buildWalletSummary("card", card);
  const text = JSON.stringify(s);
  for (const secret of ["4111", "1111 1111", "12/30", "987", "Jane", "94105"]) assert.ok(!text.includes(secret), secret);
  assert.equal(s.title, "Visa ending 4242");
  const bank = buildWalletSummary("bank", { bankName: "HDFC", accountNumber: "000123456789", iban: "GB82WEST12345698765432" });
  assert.ok(!JSON.stringify(bank).includes("0001234"));
  assert.equal(bank.last4, "6789");
  const id = buildWalletSummary("identity", { documentType: "passport", documentNumber: "P7654321", issuingCountry: "India" });
  assert.ok(!JSON.stringify(id).includes("P765432"));
  assert.equal(id.title, "Passport");
});

test("wallet helpers", () => {
  assert.equal(detectCardBrand("5555555555554444"), "Mastercard");
  assert.equal(detectCardBrand("378282246310005"), "American Express");
  assert.equal(detectCardBrand("1234"), null);
  assert.equal(last4("12 34-56"), "3456");
  assert.equal(last4("12"), null);
  assert.equal(maskKeepLast("4111 1111 1111 1111"), "\u2022\u2022\u2022\u2022 1111");
  assert.deepEqual(sensitiveKeys("card").sort(), ["cardNumber", "cvv", "expiry"]);
  assert.ok(sensitiveKeys("bank").includes("accountNumber") && !sensitiveKeys("bank").includes("bankName"));
  const legacy = { cardholderName: "A", cardNumber: "4111111111111111", expiry: "1/30", cvv: "", billingZip: "" };
  assert.deepEqual(mapToCardDetails(cardDetailsToMap(legacy)), legacy);
  assert.ok(Object.keys(WALLET_SPECS).length === 4);
});

/* ---------------------------------- tags ---------------------------------- */
test("tags and folder names are normalised and bounded", () => {
  assert.equal(normalizeTag("  #Work Stuff!! "), "work-stuff");
  assert.equal(normalizeTag("<script>"), "script");
  assert.equal(normalizeTag("x".repeat(100)).length, 30);
  assert.equal(normalizeTag("日本語"), "日本語");
  assert.deepEqual(normalizeTags(["A", "a", " b ", ""]), { ok: true, tags: ["a", "b"] });
  assert.equal(normalizeTags(Array.from({ length: MAX_TAGS_PER_ITEM + 1 }, (_, i) => `t${i}`)).ok, false);
  assert.equal(normalizeTags("nope").ok, false);
  assert.equal(normalizeTags([1]).ok, false);
  assert.deepEqual(normalizeTags(undefined), { ok: true, tags: [] });
  assert.equal(normalizeFolderName("  My \u0000  Folder  "), "My Folder");
  assert.equal(folderNameKey("Work"), folderNameKey(" work "));
  assert.equal(normalizeFolderName("x".repeat(99)).length, 40);
});

/* -------------------------------- markdown -------------------------------- */
test("markdown-lite parses the supported subset", () => {
  const blocks = parseMarkdownLite("# Title\n\nHello **bold** and _it_ `c`\n\n- a\n- b\n\n1. one\n2. two\n\n- [x] done\n- [ ] todo\n\n> quote\n\n---\n```\ncode **not bold**\n```");
  assert.deepEqual(blocks.map((b) => b.t), ["heading", "p", "ul", "ol", "checklist", "quote", "hr", "code"]);
  const cl = blocks[4] as { items: Array<{ checked: boolean }> };
  assert.deepEqual(cl.items.map((i) => i.checked), [true, false]);
  assert.equal((blocks[7] as { v: string }).v, "code **not bold**");
});

test("markdown-lite never produces unsafe links or HTML", () => {
  const nodes = parseInline("[x](javascript:alert(1)) [ok](https://a.com) [m](mailto:a@b.co) [d](data:text/html,x) <img src=x onerror=alert(1)>");
  const links = nodes.filter((n) => n.t === "link") as Array<{ href: string }>;
  assert.deepEqual(links.map((l) => l.href), ["https://a.com", "mailto:a@b.co"]);
  const text = nodes.filter((n) => n.t === "text").map((n) => (n as { v: string }).v).join("");
  assert.ok(text.includes("<img"), "HTML stays inert text (renderers escape it)");
  assert.ok(!JSON.stringify(nodes).includes('"t":"html"'));
  assert.equal(markdownToPlain("# Hi\n- **a**\n- b"), "Hi a b");
  assert.doesNotThrow(() => parseMarkdownLite("*".repeat(50_000) + "[[[(((`" .repeat(2000)));
});

/* --------------------------------- sharing -------------------------------- */
const login = {
  entryType: "login", label: "GitHub", appName: "GitHub", url: "https://github.com", authType: "password",
  username: "octocat", email: "o@x.co", password: "S3cr3t!pw", notes: "backup: 123", decryptionStatus: "ok",
  customFields: [{ label: "PIN", value: "9911", hidden: true }],
};

test("share payload: field selection, wallet and locked items refused", () => {
  const d = buildSharePayload(login as never);
  assert.ok(d.ok && d.payload.fields.map((f) => f.key).join() === "username,email,password");
  const sel = buildSharePayload(login as never, ["password", "customFields"]);
  assert.ok(sel.ok && sel.payload.fields.map((f) => f.key).join() === "password,custom_0");
  const card = buildSharePayload({ ...login, entryType: "card" } as never);
  assert.ok(!card.ok && card.code === "NOT_SHAREABLE");
  assert.ok(!buildSharePayload({ ...login, decryptionStatus: "locked" } as never).ok);
  assert.ok(!buildSharePayload({ ...login, username: null, email: null, password: null }, ["username"]).ok);
  const note = buildSharePayload({ ...login, entryType: "note", notes: "hello" } as never);
  assert.ok(note.ok && note.payload.fields[0].secret === true);
});

test("share encryption round-trips, binds to the id, and the key is not recoverable from storage", () => {
  const id = newShareId();
  assert.ok(isValidShareId(id));
  const p = buildSharePayload(login as never);
  assert.ok(p.ok);
  const enc = encryptSharePayload(id, p.payload);
  assert.equal(decryptSharePayload(id, enc.key, enc.iv, enc.ciphertext).title, "GitHub");
  assert.throws(() => decryptSharePayload(newShareId(), enc.key, enc.iv, enc.ciphertext), "wrong share id must fail (AAD)");
  const tampered = Buffer.from(enc.ciphertext, "base64"); tampered[0] ^= 1;
  assert.throws(() => decryptSharePayload(id, enc.key, enc.iv, tampered.toString("base64")));
  assert.ok(!enc.ciphertext.includes("S3cr3t"));
});

let shares: ReturnType<typeof fakeCollection>;
let events: ReturnType<typeof fakeCollection>;
beforeEach(() => {
  shares = fakeCollection();
  events = fakeCollection();
  __setShareCollectionsForTests({ shares, events });
});
async function make(over: Partial<Parameters<typeof createShare>[0]> = {}) {
  const built = buildSharePayload(login as never);
  assert.ok(built.ok);
  const r = await createShare({ ownerUserId: "owner", itemId: "item1", payload: built.payload, expiresMinutes: 60, maxViews: 1, ...over });
  assert.ok(r.ok);
  return r;
}

test("DB never contains the key, plaintext or passcode", async () => {
  const r = await make({ passcode: "open-sesame" });
  const dump = JSON.stringify(shares.docs) + JSON.stringify(events.docs);
  for (const secret of [r.key, "S3cr3t", "octocat", "open-sesame"]) assert.ok(!dump.includes(secret), secret);
});

test("a one-view share can be opened exactly once, then the ciphertext is erased", async () => {
  const r = await make();
  const first = await accessShare(r.id, undefined);
  assert.ok(first.ok);
  const payload = decryptSharePayload(r.id, r.key, first.iv, first.ciphertext);
  assert.equal(payload.fields.find((f) => f.key === "password")?.value, "S3cr3t!pw");
  const second = await accessShare(r.id, undefined);
  assert.deepEqual(second, { ok: false, reason: "unavailable" });
  assert.equal(shares.docs[0].ciphertext, null, "ciphertext wiped after last view");
});

test("concurrent requests cannot exceed the view limit", async () => {
  const r = await make({ maxViews: 3 });
  const results = await Promise.all(Array.from({ length: 10 }, () => accessShare(r.id, undefined)));
  assert.equal(results.filter((x) => x.ok).length, 3);
});

test("expiry is enforced", async () => {
  const t0 = 1_000_000_000_000;
  const r = await make({ now: t0, expiresMinutes: 10 });
  assert.equal((await accessShare(r.id, undefined, undefined, t0 + 11 * 60_000)).ok, false);
  assert.equal((await getPublicMeta(r.id, t0 + 11 * 60_000)).available, false);
  assert.equal((await accessShare(r.id, undefined, undefined, t0 + 5 * 60_000)).ok, true);
});

test("revocation works immediately, only for the owner, and is audited", async () => {
  const r = await make({ maxViews: 5 });
  assert.equal(await revokeShare("mallory", r.id), "not_found");
  assert.equal((await accessShare(r.id, undefined)).ok, true);
  assert.equal(await revokeShare("owner", r.id), "revoked");
  assert.equal(await revokeShare("owner", r.id), "already");
  assert.equal((await accessShare(r.id, undefined)).ok, false);
  assert.equal(shares.docs[0].ciphertext, null);
  const ev = await listShareEvents("owner", r.id);
  assert.deepEqual(ev!.map((e) => e.type).sort(), ["created", "denied_unavailable", "revoked", "viewed"]);
  assert.equal(await listShareEvents("mallory", r.id), null);
});

test("passcode: required, wrong attempts counted, lockout, correct passcode works", async () => {
  const r = await make({ passcode: "correct-horse", maxViews: 5 });
  assert.equal((await getPublicMeta(r.id)).requiresPasscode, true);
  assert.deepEqual(await accessShare(r.id, undefined), { ok: false, reason: "passcode_required" });
  const w1 = await accessShare(r.id, "wrong-one-1");
  assert.deepEqual(w1, { ok: false, reason: "passcode_wrong", attemptsLeft: 4 });
  for (let i = 0; i < 3; i++) await accessShare(r.id, `wrong-${i}-xx`);
  const locked = await accessShare(r.id, "wrong-last-xx");
  assert.equal(locked.ok === false && locked.reason, "locked");
  const stillLocked = await accessShare(r.id, "correct-horse");
  assert.equal(stillLocked.ok === false && stillLocked.reason, "locked", "even the right passcode is refused while locked");
  assert.equal(shares.docs[0].viewCount, 0, "no view consumed by failed attempts");
  const later = await accessShare(r.id, "correct-horse", undefined, Date.now() + 16 * 60_000);
  assert.equal(later.ok, true);
});

test("audit entries hold only coarse hints and device labels", async () => {
  const r = await make();
  await accessShare(r.id, undefined, { ip: "203.0.113.55", userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 Safari/537.36" });
  const view = events.docs.find((e: { type: string; }) => e.type === "viewed")!;
  assert.equal(view.ipHint, "203.0.113.x");
  assert.equal(view.device, "Chrome on Windows");
  assert.ok(!JSON.stringify(events.docs).includes("203.0.113.55"));
});

test("owner list shows status, never ciphertext or key; limit and validation", async () => {
  const r = await make({ maxViews: 2 });
  await accessShare(r.id, undefined);
  const [row] = await listShares("owner");
  assert.deepEqual([row.status, row.viewCount, row.viewsLeft, row.hasPasscode], ["active", 1, 1, false]);
  assert.ok(!JSON.stringify(row).includes(r.key) && !JSON.stringify(row).includes("ciphertext"));
  assert.equal((await listShares("someone-else")).length, 0);
  assert.equal(createShareSchema.safeParse({ itemId: "a", expiresMinutes: "60" }).success, true);
  assert.equal(createShareSchema.safeParse({ itemId: "a", expiresMinutes: 5 }).success, false);
  assert.equal(createShareSchema.safeParse({ itemId: "a", maxViews: 1000 }).success, false);
  assert.equal(createShareSchema.safeParse({ itemId: "a", passcode: "123" }).success, false);
  assert.equal(createShareSchema.safeParse({ itemId: "a", evil: 1 }).success, false);
  assert.equal(isValidShareId("short"), false);
});

/* --------------------------------- folders -------------------------------- */
import { __setFolderCollectionsForTests, createFolder, deleteFolder, ownedFolderId, updateFolder } from "../src/lib/folders";
import { validateBackupEntries, mapBackupEntry } from "../src/lib/import-schema";
import { decryptVaultBackup, encryptVaultBackup, buildBackupPlaintext, verifyBackupContents } from "../src/lib/backup-crypto";

test("folders: create, duplicate names, rename, ownership", async () => {
  const folders = fakeCollection();
  const items = fakeCollection();
  items.aggregate = () => ({ toArray: async () => [] }); // counts need a real aggregation pipeline (not simulated)
  __setFolderCollectionsForTests({ folders, items });
  const a = await createFolder("alice", "  Work ");
  assert.ok(a.ok);
  assert.equal((await createFolder("alice", "work")).ok, false, "case-insensitive duplicate");
  assert.equal((await createFolder("bob", "work")).ok, true, "other users may reuse the name");
  assert.equal((await createFolder("alice", "   ")).ok, false);
  const id = (a as { folder: { id: string } }).folder.id;
  assert.equal(await ownedFolderId("alice", id), id);
  assert.equal(await ownedFolderId("bob", id), null, "foreign folder ids are rejected");
  assert.equal(await ownedFolderId("alice", "not-an-id"), null);
  const r = await updateFolder("alice", id, { name: "Job" });
  assert.ok(r.ok && r.folder.name === "Job");
  assert.equal((await updateFolder("bob", id, { name: "Hack" })).ok, false, "cannot rename someone else's folder");
});

test("deleting a folder never deletes entries: they are moved to 'no folder'", async () => {
  const folders = fakeCollection();
  const items = fakeCollection();
  __setFolderCollectionsForTests({ folders, items });
  const f = await createFolder("alice", "Temp");
  assert.ok(f.ok);
  const id = f.folder.id;
  await items.insertOne({ ownerUserId: "alice", folderId: id, label: "one" });
  await items.insertOne({ ownerUserId: "alice", folderId: id, label: "two", deletedAt: new Date() });
  await items.insertOne({ ownerUserId: "bob", folderId: id, label: "not mine" });
  const out = await deleteFolder("alice", id);
  assert.ok(out.ok && out.unfiledCount === 2);
  assert.equal(items.docs.length, 3, "no entry was deleted");
  assert.deepEqual(items.docs.map((d: { folderId: unknown }) => d.folderId), [null, null, id], "only the owner's entries were unfiled");
  assert.equal((await deleteFolder("bob", id)).ok, false, "folder is already gone / not bob's");
});

/* ----------------------- backups carry the new fields ---------------------- */
test("encrypted backup round-trips wallet details, tags, folder and note format", async () => {
  const entries = [
    { id: "1", entryType: "card", url: "https://payment-cards.local", label: "HDFC", walletKind: "bank", walletDetails: { bankName: "HDFC", accountNumber: "000123456789", routingCode: "HDFC0001" }, tags: ["Money", "main"], folderName: "Finance", category: "finance" },
    { id: "2", entryType: "note", url: "https://secure-note.local", label: "Plan", notes: "# Plan\n- [ ] a", noteFormat: "markdown", tags: ["todo"], folderName: "", category: "personal" },
    { id: "3", entryType: "card", url: "https://payment-cards.local", label: "Legacy", cardDetails: { cardholderName: "", cardNumber: "", expiry: "", cvv: "", billingZip: "" }, walletKind: "card", walletDetails: {}, category: "finance" },
  ];
  const pass = "correct horse battery";
  const env = await encryptVaultBackup(buildBackupPlaintext({ entries, owner: { name: "A", email: "a@b.co" } }), pass, { entryCount: entries.length });
  const { plaintext, inspection } = await decryptVaultBackup(JSON.stringify(env), pass);
  const v = validateBackupEntries(verifyBackupContents(plaintext, inspection).entries);
  assert.equal(v.entries[0].walletKind, "bank");
  assert.equal(v.entries[0].walletDetails?.accountNumber, "000123456789");
  assert.deepEqual(v.entries[0].tags, ["money", "main"]);
  assert.equal(v.entries[0].folderName, "Finance");
  assert.equal(v.entries[1].noteFormat, "markdown");
  assert.equal(v.entries.length, 3, "a legacy empty card does not reject the whole backup (lenient restore)");
});

test("a backup with an unknown wallet field or too many tags is rejected as a whole", () => {
  const base = { entryType: "card", url: "https://payment-cards.local", label: "x", category: "finance" };
  assert.throws(() => validateBackupEntries([{ ...base, walletKind: "bank", walletDetails: { bankName: "x", cvvOfSomething: "1" } }]), (e: any) => e.code === "BACKUP_ENTRIES_INVALID");
  assert.throws(() => validateBackupEntries([{ ...base, tags: Array.from({ length: 15 }, (_, i) => `t${i}`) }]), (e: any) => e.code === "BACKUP_ENTRIES_INVALID");
  assert.equal(mapBackupEntry({ ...base, walletKind: "nonsense" }).walletKind, undefined);
});
