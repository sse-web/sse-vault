import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  BackupError,
  buildBackupPlaintext,
  decryptVaultBackup,
  encryptVaultBackup,
  inspectBackupEnvelope,
  verifyBackupContents,
} from "../src/lib/backup-crypto";
import { mapBackupEntry, validateBackupEntries } from "../src/lib/import-schema";

const PASS = "correct horse battery";
const entries = [
  { id: "1", entryType: "login", url: "https://github.com", label: "GitHub", authType: "password", email: "a@b.co", username: "", password: "S3cret!pass", totpSecret: "JBSWY3DP", securityCodes: [{ id: "c1", code: "12345678", used: false }, { id: "c2", code: null, used: true }], category: "dev", favorite: true, decryptionStatus: "ok" },
  { id: "2", entryType: "card", url: "https://payment-cards.local", label: "Visa", authType: "password", cardDetails: { cardholderName: "A B", cardNumber: "4111111111111111", expiry: "12/30", cvv: "123", billingZip: "1" }, customFields: [{ id: "f1", label: "PIN", value: "9", hidden: true }], category: "finance" },
];

async function make(pass = PASS, e: unknown[] = entries) {
  const plaintext = buildBackupPlaintext({ entries: e, owner: { name: "A", email: "a@b.co" } });
  return encryptVaultBackup(plaintext, pass, { entryCount: e.length });
}

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => e instanceof BackupError && e.code === code, `expected ${code}`);
}

test("v2 round trip verifies checksum and entries", async () => {
  const env = await make();
  assert.equal(env.version, 2);
  const raw = JSON.stringify(env);
  const { plaintext, inspection } = await decryptVaultBackup(raw, PASS);
  const v = verifyBackupContents(plaintext, inspection);
  assert.equal(v.checksumVerified, true);
  assert.equal(v.entries.length, 2);
  const valid = validateBackupEntries(v.entries);
  assert.equal(valid.typeCounts.card, 1);
  // card details + custom fields survive (the old restore path dropped them)
  const card = valid.entries[1];
  assert.equal(card.cardDetails?.cardNumber, "4111111111111111");
  assert.equal(card.customFields[0].label, "PIN");
});

test("wrong passphrase is reported distinctly from corruption", async () => {
  const raw = JSON.stringify(await make());
  await rejects(decryptVaultBackup(raw, "not the passphrase"), "BACKUP_WRONG_PASSPHRASE");
  await rejects(decryptVaultBackup(raw, "   "), "BACKUP_PASSPHRASE_REQUIRED");
});

test("tampered ciphertext / tag is reported as corruption", async () => {
  const env: any = await make();
  const ct = Buffer.from(env.ciphertext, "base64");
  ct[0] ^= 0xff;
  await rejects(decryptVaultBackup(JSON.stringify({ ...env, ciphertext: ct.toString("base64") }), PASS), "BACKUP_CORRUPTED");
  await rejects(decryptVaultBackup(JSON.stringify({ ...env, tag: "0".repeat(32) }), PASS), "BACKUP_CORRUPTED");
});

test("header fields are authenticated (entryCount / createdAt tampering fails)", async () => {
  const env: any = await make();
  await rejects(decryptVaultBackup(JSON.stringify({ ...env, entryCount: 99 }), PASS), "BACKUP_CORRUPTED");
  await rejects(decryptVaultBackup(JSON.stringify({ ...env, createdAt: "2001-01-01T00:00:00.000Z" }), PASS), "BACKUP_CORRUPTED");
});

test("plaintext checksum mismatch is detected", async () => {
  const good = JSON.parse(buildBackupPlaintext({ entries, owner: { name: "A", email: "a@b.co" } }));
  good.entries[0].password = "changed-after-checksum";
  const env = await encryptVaultBackup(JSON.stringify(good), PASS, { entryCount: entries.length });
  const { plaintext, inspection } = await decryptVaultBackup(JSON.stringify(env), PASS);
  assert.throws(() => verifyBackupContents(plaintext, inspection), (e: any) => e.code === "BACKUP_INTEGRITY_FAILED");
});

test("format and version validation", () => {
  const inspect = (o: unknown) => () => inspectBackupEnvelope(typeof o === "string" ? o : JSON.stringify(o));
  assert.throws(inspect("not json"), (e: any) => e.code === "BACKUP_INVALID_JSON");
  assert.throws(inspect({ format: "something-else" }), (e: any) => e.code === "BACKUP_UNSUPPORTED_FORMAT");
  assert.throws(inspect({ format: "sse-vault-encrypted", version: 99 }), (e: any) => e.code === "BACKUP_UNSUPPORTED_VERSION");
  assert.throws(inspect({ format: "sse-vault-encrypted", version: 2, kdf: "pbkdf2-sha256" }), (e: any) => e.code === "BACKUP_MALFORMED");
  assert.throws(inspect([]), (e: any) => e.code === "BACKUP_UNSUPPORTED_FORMAT");
});

test("v2 rejects out-of-range iterations instead of silently falling back", async () => {
  const env: any = await make();
  assert.throws(() => inspectBackupEnvelope(JSON.stringify({ ...env, iterations: 50_000_000 })), (e: any) => e.code === "BACKUP_MALFORMED");
});

test("legacy v1 backups (old writer) still restore", async () => {
  // Re-implementation of the ORIGINAL v1 writer, to prove backward compatibility.
  const plaintext = JSON.stringify({ exportedAt: "2025-01-01", owner: {}, totalEntries: 1, entries: [entries[0]] });
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(PASS, salt, 120_000, 32, "sha256");
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  const v1 = { format: "sse-vault-encrypted", version: 1, kdf: "pbkdf2-sha256", iterations: 120_000, salt: salt.toString("hex"), iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ciphertext: enc.toString("base64") };
  const { plaintext: out, inspection } = await decryptVaultBackup(JSON.stringify(v1), PASS);
  const v = verifyBackupContents(out, inspection);
  assert.equal(v.version, 1);
  assert.equal(v.checksumVerified, false);
  assert.equal(v.entries.length, 1);
  await rejects(decryptVaultBackup(JSON.stringify(v1), "wrong-pass-123"), "BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED");
});

test("short passphrases are refused on export", async () => {
  await rejects(make("short"), "BACKUP_PASSPHRASE_TOO_SHORT");
});

test("errors never contain the passphrase or entry contents", async () => {
  const secret = "my-super-secret-passphrase";
  const raw = JSON.stringify(await make(PASS));
  try { await decryptVaultBackup(raw, secret); assert.fail("should throw"); }
  catch (e: any) {
    const text = JSON.stringify({ m: e.message, g: e.guidance, d: e.details });
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes("S3cret!pass"));
  }
});

test("restore is all-or-nothing: one bad entry rejects the whole backup, without leaking values", () => {
  const bad = [{ ...entries[0] }, { ...entries[1], label: "x".repeat(500), cardDetails: { cardNumber: "SENSITIVE-9999" } }];
  try { validateBackupEntries(bad); assert.fail("should throw"); }
  catch (e: any) {
    assert.equal(e.code, "BACKUP_ENTRIES_INVALID");
    assert.match(e.details[0], /Entry 2/);
    assert.ok(!JSON.stringify(e.details).includes("SENSITIVE-9999"));
  }
  assert.throws(() => validateBackupEntries(["not-an-object" as unknown]), (e: any) => e.code === "BACKUP_ENTRIES_INVALID");
});

test("unknown categories degrade to 'other' instead of failing; archived state is kept", () => {
  const m = mapBackupEntry({ ...entries[0], category: "future-category", archivedAt: "2025-01-01" });
  assert.equal(m.category, "other");
  assert.equal(m.archived, true);
});

test("empty backups are rejected", async () => {
  const env = await make(PASS, []);
  const { plaintext, inspection } = await decryptVaultBackup(JSON.stringify(env), PASS);
  assert.throws(() => verifyBackupContents(plaintext, inspection), (e: any) => e.code === "BACKUP_EMPTY");
});
