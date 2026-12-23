/**
 * Encrypted SSE Vault backups (.ssevault).
 *
 * Format history
 * - v1 (legacy, still readable): PBKDF2-SHA256 (120k) -> AES-256-GCM, no
 *   authenticated header, no way to tell a wrong passphrase from corruption.
 * - v2 (written by this version):
 *     * PBKDF2-SHA256, 600k iterations, 64 derived bytes split into an
 *       encryption key and a separate key-check key.
 *     * `kcv`: HMAC(keyCheckKey, constant). Lets us report "wrong passphrase"
 *       distinctly from "corrupted file" without decrypting anything.
 *     * AES-GCM additional authenticated data binds format/version/kdf/
 *       iterations/createdAt/entryCount, so tampering with the header fails
 *       authentication.
 *     * The plaintext carries a SHA-256 checksum + entry count which are
 *       verified after decryption (integrity verification).
 *
 * Passphrases, derived keys and decrypted content are never logged and never
 * included in error messages.
 */

import crypto from "crypto";
import { promisify } from "util";

const pbkdf2 = promisify(crypto.pbkdf2);

export const BACKUP_FORMAT = "sse-vault-encrypted" as const;
export const BACKUP_SCHEMA = "sse-vault-backup" as const;
export const CURRENT_BACKUP_VERSION = 2;
export const SUPPORTED_BACKUP_VERSIONS = [1, 2] as const;

const V1_ITERATIONS = 120_000;
const V2_ITERATIONS = 600_000;
const V2_MIN_ITERATIONS = 100_000;
const V2_MAX_ITERATIONS = 1_000_000;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;
export const MAX_BACKUP_FILE_CHARS = 30_000_000;
const KCV_LABEL = "sse-vault-backup-key-check";

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type BackupErrorCode =
  | "BACKUP_TOO_LARGE"
  | "BACKUP_INVALID_JSON"
  | "BACKUP_UNSUPPORTED_FORMAT"
  | "BACKUP_UNSUPPORTED_VERSION"
  | "BACKUP_MALFORMED"
  | "BACKUP_PASSPHRASE_REQUIRED"
  | "BACKUP_PASSPHRASE_TOO_SHORT"
  | "BACKUP_WRONG_PASSPHRASE"
  | "BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED"
  | "BACKUP_CORRUPTED"
  | "BACKUP_INTEGRITY_FAILED"
  | "BACKUP_ENTRIES_INVALID"
  | "BACKUP_EMPTY";

const GUIDANCE: Record<BackupErrorCode, string> = {
  BACKUP_TOO_LARGE:
    "This file is larger than a normal SSE Vault backup. Make sure you selected the .ssevault file, not another file.",
  BACKUP_INVALID_JSON:
    "The file is not a readable .ssevault backup. It may have been edited, truncated during download, or converted by another app. Re-download or re-export the original file and try again.",
  BACKUP_UNSUPPORTED_FORMAT:
    "This is not an encrypted SSE Vault backup. If it is a plain JSON or CSV export, use the normal import option instead.",
  BACKUP_UNSUPPORTED_VERSION:
    "This backup was created by a newer version of SSE Vault. Update SSE Vault (web or app) and try again.",
  BACKUP_MALFORMED:
    "The backup file is missing required parts. Use the original file from your export, or restore from another copy.",
  BACKUP_PASSPHRASE_REQUIRED:
    "Enter the passphrase you chose when you exported this backup.",
  BACKUP_PASSPHRASE_TOO_SHORT: `Backup passphrases must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
  BACKUP_WRONG_PASSPHRASE:
    "That passphrase does not match this backup. Check for typos, caps lock and keyboard layout. Backup passphrases cannot be recovered or reset: if it is lost, restore from a different backup or export a new one from a device that is still signed in.",
  BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED:
    "Either the passphrase is wrong or the file is damaged (older backups cannot tell these apart). Try the passphrase again carefully; if it keeps failing, try another copy of the backup.",
  BACKUP_CORRUPTED:
    "The passphrase is correct but the file is damaged or has been modified, so nothing was imported. Try another copy of the backup, or export a fresh one from a signed-in device.",
  BACKUP_INTEGRITY_FAILED:
    "The decrypted data does not match the backup's integrity checksum, so nothing was imported. Use another copy of the backup or export a fresh one.",
  BACKUP_ENTRIES_INVALID:
    "Some entries in this backup are invalid, so nothing was imported (imports are all-or-nothing). Export a fresh backup from a healthy vault.",
  BACKUP_EMPTY: "This backup contains no entries.",
};

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  readonly guidance: string;
  readonly details?: string[];
  constructor(code: BackupErrorCode, message: string, details?: string[]) {
    super(message);
    this.name = "BackupError";
    this.code = code;
    this.guidance = GUIDANCE[code];
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

interface EnvelopeBase {
  format: typeof BACKUP_FORMAT;
  kdf: "pbkdf2-sha256";
  iterations: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}
export interface EncryptedVaultBackupEnvelopeV1 extends EnvelopeBase {
  version: 1;
}
export interface EncryptedVaultBackupEnvelopeV2 extends EnvelopeBase {
  version: 2;
  /** Key-check value (hex HMAC). */
  kcv: string;
  createdAt: string;
  entryCount: number;
}
export type EncryptedVaultBackupEnvelope =
  | EncryptedVaultBackupEnvelopeV1
  | EncryptedVaultBackupEnvelopeV2;

export interface BackupInspection {
  version: 1 | 2;
  createdAt: string | null;
  /** Declared entry count (v2 only; authenticated by GCM AAD). */
  entryCount: number | null;
  iterations: number;
  envelope: EncryptedVaultBackupEnvelope;
}

export interface BackupPlaintext {
  schema: typeof BACKUP_SCHEMA;
  schemaVersion: 2;
  exportedAt: string;
  owner: { name: string; email: string };
  totalEntries: number;
  entries: unknown[];
  /** hex SHA-256 of stableStringify(entries). */
  checksum: string;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Deterministic JSON (sorted keys) used for checksums. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function checksumEntries(entries: unknown[]): string {
  return crypto.createHash("sha256").update(stableStringify(entries), "utf8").digest("hex");
}

function normalizePassphrase(passphrase: string, version: 1 | 2): string {
  const trimmed = passphrase.trim();
  // v1 files were derived from the raw trimmed string; keep that exactly.
  return version === 2 ? trimmed.normalize("NFC") : trimmed;
}

const HEX = (len: number) => new RegExp(`^[0-9a-f]{${len}}$`, "i");

function aad(env: {
  version: number;
  kdf: string;
  iterations: number;
  createdAt: string;
  entryCount: number;
}): Buffer {
  return Buffer.from(
    [BACKUP_FORMAT, env.version, env.kdf, env.iterations, env.createdAt, env.entryCount].join("|"),
    "utf8"
  );
}

async function deriveKeys(pass: string, salt: Buffer, iterations: number) {
  const derived = await pbkdf2(pass, salt, iterations, 64, "sha256");
  return { encKey: derived.subarray(0, 32), checkKey: derived.subarray(32, 64) };
}

function computeKcv(checkKey: Buffer): string {
  return crypto.createHmac("sha256", checkKey).update(KCV_LABEL).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Build plaintext                                                            */
/* -------------------------------------------------------------------------- */

export function buildBackupPlaintext(params: {
  entries: unknown[];
  owner: { name: string; email: string };
  exportedAt?: string;
}): string {
  const payload: BackupPlaintext = {
    schema: BACKUP_SCHEMA,
    schemaVersion: 2,
    exportedAt: params.exportedAt ?? new Date().toISOString(),
    owner: params.owner,
    totalEntries: params.entries.length,
    entries: params.entries,
    checksum: checksumEntries(params.entries),
  };
  return JSON.stringify(payload);
}

/* -------------------------------------------------------------------------- */
/* Encrypt                                                                    */
/* -------------------------------------------------------------------------- */

export async function encryptVaultBackup(
  plaintextJson: string,
  passphrase: string,
  meta: { entryCount: number; createdAt?: string }
): Promise<EncryptedVaultBackupEnvelopeV2> {
  const pass = normalizePassphrase(passphrase, 2);
  if (pass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      "BACKUP_PASSPHRASE_TOO_SHORT",
      `Backup passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    );
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const createdAt = meta.createdAt ?? new Date().toISOString();
  const { encKey, checkKey } = await deriveKeys(pass, salt, V2_ITERATIONS);

  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(
    aad({
      version: 2,
      kdf: "pbkdf2-sha256",
      iterations: V2_ITERATIONS,
      createdAt,
      entryCount: meta.entryCount,
    })
  );
  const encrypted = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: BACKUP_FORMAT,
    version: 2,
    kdf: "pbkdf2-sha256",
    iterations: V2_ITERATIONS,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    ciphertext: encrypted.toString("base64"),
    kcv: computeKcv(checkKey),
    createdAt,
    entryCount: meta.entryCount,
  };
}

/* -------------------------------------------------------------------------- */
/* Inspect (format + version validation, no passphrase needed)                */
/* -------------------------------------------------------------------------- */

export function inspectBackupEnvelope(rawText: string): BackupInspection {
  if (typeof rawText !== "string" || rawText.length === 0) {
    throw new BackupError("BACKUP_INVALID_JSON", "The backup file is empty.");
  }
  if (rawText.length > MAX_BACKUP_FILE_CHARS) {
    throw new BackupError("BACKUP_TOO_LARGE", "The backup file is too large.");
  }
  let env: unknown;
  try {
    env = JSON.parse(rawText);
  } catch {
    throw new BackupError("BACKUP_INVALID_JSON", "Invalid .ssevault encrypted backup file.");
  }
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw new BackupError("BACKUP_UNSUPPORTED_FORMAT", "Unrecognized .ssevault backup format.");
  }
  const e = env as Record<string, unknown>;
  if (e.format !== BACKUP_FORMAT) {
    throw new BackupError("BACKUP_UNSUPPORTED_FORMAT", "Unrecognized .ssevault backup format.");
  }
  const version = e.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new BackupError("BACKUP_MALFORMED", "The backup has no valid version.");
  }
  if (version > CURRENT_BACKUP_VERSION) {
    throw new BackupError(
      "BACKUP_UNSUPPORTED_VERSION",
      `This backup uses format version ${version}, which this version of SSE Vault cannot read.`
    );
  }

  const problems: string[] = [];
  if (e.kdf !== "pbkdf2-sha256") problems.push("kdf");
  if (typeof e.salt !== "string" || !HEX(32).test(e.salt)) problems.push("salt");
  if (typeof e.iv !== "string" || !HEX(24).test(e.iv)) problems.push("iv");
  if (typeof e.tag !== "string" || !HEX(32).test(e.tag)) problems.push("tag");
  if (
    typeof e.ciphertext !== "string" ||
    e.ciphertext.length === 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(e.ciphertext)
  ) {
    problems.push("ciphertext");
  }

  if (version === 1) {
    if (problems.length) {
      throw new BackupError(
        "BACKUP_MALFORMED",
        "The backup file is missing or has invalid fields.",
        problems
      );
    }
    const it = e.iterations;
    // v1 behaviour preserved: out-of-range iterations fell back to the default.
    const iterations =
      typeof it === "number" && Number.isInteger(it) && it >= 10_000 && it <= 500_000
        ? it
        : V1_ITERATIONS;
    return {
      version: 1,
      createdAt: null,
      entryCount: null,
      iterations,
      envelope: {
        ...(e as unknown as EncryptedVaultBackupEnvelopeV1),
        version: 1,
        iterations,
      },
    };
  }

  // v2: every header field is mandatory and range-checked (no silent fallbacks).
  const it = e.iterations;
  if (
    typeof it !== "number" ||
    !Number.isInteger(it) ||
    it < V2_MIN_ITERATIONS ||
    it > V2_MAX_ITERATIONS
  ) {
    problems.push("iterations");
  }
  if (typeof e.kcv !== "string" || !HEX(64).test(e.kcv)) problems.push("kcv");
  if (typeof e.createdAt !== "string" || Number.isNaN(Date.parse(e.createdAt))) {
    problems.push("createdAt");
  }
  if (
    typeof e.entryCount !== "number" ||
    !Number.isInteger(e.entryCount) ||
    e.entryCount < 0 ||
    e.entryCount > 100_000
  ) {
    problems.push("entryCount");
  }
  if (problems.length) {
    throw new BackupError(
      "BACKUP_MALFORMED",
      "The backup file is missing or has invalid fields.",
      problems
    );
  }
  return {
    version: 2,
    createdAt: e.createdAt as string,
    entryCount: e.entryCount as number,
    iterations: it as number,
    envelope: e as unknown as EncryptedVaultBackupEnvelopeV2,
  };
}

/* -------------------------------------------------------------------------- */
/* Decrypt                                                                    */
/* -------------------------------------------------------------------------- */

export async function decryptVaultBackup(
  rawText: string,
  passphrase: string
): Promise<{ plaintext: string; inspection: BackupInspection }> {
  const inspection = inspectBackupEnvelope(rawText);
  if (typeof passphrase !== "string" || !passphrase.trim()) {
    throw new BackupError("BACKUP_PASSPHRASE_REQUIRED", "A passphrase is required.");
  }
  const { envelope } = inspection;
  const pass = normalizePassphrase(passphrase, inspection.version);
  const salt = Buffer.from(envelope.salt, "hex");
  const iv = Buffer.from(envelope.iv, "hex");
  const tag = Buffer.from(envelope.tag, "hex");
  const { encKey, checkKey } = await deriveKeys(pass, salt, inspection.iterations);

  if (envelope.version === 2) {
    const expected = Buffer.from(envelope.kcv, "hex");
    const actual = Buffer.from(computeKcv(checkKey), "hex");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      throw new BackupError("BACKUP_WRONG_PASSPHRASE", "Incorrect backup passphrase.");
    }
  }

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, iv);
    if (envelope.version === 2) {
      decipher.setAAD(
        aad({
          version: 2,
          kdf: envelope.kdf,
          iterations: envelope.iterations,
          createdAt: envelope.createdAt,
          entryCount: envelope.entryCount,
        })
      );
    }
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]);
    return { plaintext: decrypted.toString("utf8"), inspection };
  } catch {
    throw envelope.version === 2
      ? new BackupError("BACKUP_CORRUPTED", "The backup file is corrupted or was modified.")
      : new BackupError(
          "BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED",
          "Wrong backup passphrase or corrupted .ssevault file."
        );
  }
}

/* -------------------------------------------------------------------------- */
/* Verify decrypted content                                                   */
/* -------------------------------------------------------------------------- */

export interface VerifiedBackupContents {
  version: 1 | 2;
  createdAt: string | null;
  exportedAt: string | null;
  ownerEmail: string | null;
  entries: unknown[];
  /** True when a v2 checksum was present and matched. */
  checksumVerified: boolean;
}

/**
 * Parse decrypted plaintext and verify its integrity data.
 * v2: schema marker, entry count (envelope AAD vs payload) and SHA-256 checksum.
 * v1/legacy: structural checks only (no checksum existed).
 */
export function verifyBackupContents(
  plaintext: string,
  inspection: BackupInspection
): VerifiedBackupContents {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new BackupError("BACKUP_CORRUPTED", "The decrypted backup is not valid JSON.");
  }

  let entries: unknown[] | null = null;
  let exportedAt: string | null = null;
  let ownerEmail: string | null = null;
  let checksumVerified = false;

  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed && typeof parsed === "object") {
    const p = parsed as Record<string, unknown>;
    if (Array.isArray(p.entries)) entries = p.entries;
    if (typeof p.exportedAt === "string") exportedAt = p.exportedAt;
    const owner = p.owner as Record<string, unknown> | undefined;
    if (owner && typeof owner.email === "string") ownerEmail = owner.email;

    if (inspection.version === 2) {
      if (p.schema !== BACKUP_SCHEMA || p.schemaVersion !== 2 || !entries) {
        throw new BackupError("BACKUP_INTEGRITY_FAILED", "Backup payload schema mismatch.");
      }
      if (
        typeof p.totalEntries !== "number" ||
        p.totalEntries !== entries.length ||
        inspection.entryCount !== entries.length
      ) {
        throw new BackupError("BACKUP_INTEGRITY_FAILED", "Backup entry count mismatch.");
      }
      if (typeof p.checksum !== "string" || !HEX(64).test(p.checksum)) {
        throw new BackupError("BACKUP_INTEGRITY_FAILED", "Backup checksum is missing.");
      }
      const actual = Buffer.from(checksumEntries(entries), "hex");
      const expected = Buffer.from(p.checksum, "hex");
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        throw new BackupError("BACKUP_INTEGRITY_FAILED", "Backup checksum mismatch.");
      }
      checksumVerified = true;
    }
  }

  if (!entries) {
    throw new BackupError("BACKUP_MALFORMED", "The backup does not contain an entries list.");
  }
  if (entries.length === 0) {
    throw new BackupError("BACKUP_EMPTY", "The backup contains no entries.");
  }

  return {
    version: inspection.version,
    createdAt: inspection.createdAt,
    exportedAt,
    ownerEmail,
    entries,
    checksumVerified,
  };
}
