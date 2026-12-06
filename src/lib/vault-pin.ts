import crypto from "crypto";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { getSession } from "./auth";
import { getVaultCollections } from "./mongodb";
import { getVaultSession, type VaultUserSession } from "./session";
import { enforceVaultEndpointScope } from "./scope-enforcement";
import { isSseEmailConfigured } from "./sse-email";

export const PIN_COOKIE_NAME = "sse_vault_pin_unlock";
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 2 * 60 * 1000; // 2 minutes after 5 wrong PINs
const RESET_WINDOW_MS = 15 * 60 * 1000; // 15 minutes after SSE Accounts re-auth
const ALLOWED_AUTOLOCK = new Set([0, 1, 5, 15, 30, 60]);

export interface StoredSecurityQuestion {
  question: string;
  answerHash: string;
  answerSalt: string;
}

export interface VaultPinStatus {
  hasPin: boolean;
  unlocked: boolean;
  autoLockMinutes: number;
  failedAttempts: number;
  lockedUntil: string | null;
  hasWebAuthn?: boolean;
  webAuthnCount?: number;
  hasSecurityQuestions?: boolean;
  securityQuestions?: string[];
  canResetPin?: boolean;
  emailAlertsConfigured?: boolean;
  emailAlertsEnabled?: boolean;
}

function getSigningSecret(): string {
  return (
    process.env.SESSION_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    process.env.VAULT_ENCRYPTION_SECRET ||
    "dev-vault-pin-signing-fallback"
  ).trim();
}

function isProductionHttps(): boolean {
  const url = (
    process.env.BETTER_AUTH_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    ""
  ).trim();
  if (url.startsWith("https://")) return true;
  return process.env.NODE_ENV === "production";
}

export function isValidSixDigitPin(pin: string): boolean {
  return /^\d{6}$/.test((pin || "").trim());
}

export function hashVaultPin(pin: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(pin, salt, 64).toString("hex");
  return { hash, salt };
}

export function verifyVaultPinHash(
  pin: string,
  expectedHash: string,
  salt: string
): boolean {
  try {
    const derived = crypto.scryptSync(pin, salt, 64);
    const expected = Buffer.from(expectedHash, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Normalizes a security question answer so comparison is strictly
 * case-insensitive and ignores leading/trailing or repeated spaces.
 */
export function normalizeSecurityAnswer(answer: string): string {
  return (answer || "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function hashSecurityAnswer(answer: string): {
  answerHash: string;
  answerSalt: string;
} {
  const normalized = normalizeSecurityAnswer(answer);
  const { hash, salt } = hashVaultPin(normalized);
  return { answerHash: hash, answerSalt: salt };
}

export function verifySecurityAnswer(
  answer: string,
  expectedHash: string,
  salt: string
): boolean {
  const normalized = normalizeSecurityAnswer(answer);
  if (!normalized) return false;
  return verifyVaultPinHash(normalized, expectedHash, salt);
}

/** Hard ceiling for one unlocked session (12 hours), regardless of auto-lock setting. */
export const UNLOCK_SESSION_MAX_MINUTES = 60 * 12;

export function signPinUnlockToken(params: {
  userId: string;
  pinVersion: number;
  autoLockMinutes: number;
}): { token: string; maxAgeSeconds?: number } {
  // The auto-lock timer is enforced by the clients and only counts time the app
  // (or browser tab) spends in the BACKGROUND. The token used to expire
  // `autoLockMinutes` after unlocking, so the server silently started refusing
  // requests (HTTP 423) while the user was still actively working. It now only
  // carries a hard safety ceiling.
  const exp = Date.now() + UNLOCK_SESSION_MAX_MINUTES * 60 * 1000;

  const payload = Buffer.from(
    JSON.stringify({
      uid: params.userId,
      ver: params.pinVersion,
      exp,
    }),
    "utf8"
  ).toString("base64url");

  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");

  return {
    token: `${payload}.${sig}`,
    // No maxAge => session cookie, so closing the browser still locks the vault.
    maxAgeSeconds: undefined as number | undefined,
  };
}

export function verifyPinUnlockToken(
  token: string | undefined | null,
  expectedUserId: string,
  expectedPinVersion: number
): boolean {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");

  try {
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

    const decoded = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as { uid?: string; ver?: number; exp?: number };

    if (decoded.uid !== expectedUserId) return false;
    if (decoded.ver !== expectedPinVersion) return false;
    if (!decoded.exp || Date.now() > decoded.exp) return false;

    return true;
  } catch {
    return false;
  }
}

export function applyPinUnlockCookie(
  res: NextResponse,
  params: { userId: string; pinVersion: number; autoLockMinutes: number }
) {
  const { token, maxAgeSeconds } = signPinUnlockToken(params);
  res.cookies.set(PIN_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProductionHttps(),
    path: "/",
    ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds } : {}),
  });
}

export function clearPinUnlockCookie(res: NextResponse) {
  res.cookies.set(PIN_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isProductionHttps(),
    path: "/",
    maxAge: 0,
  });
}

export function sanitizeAutoLockMinutes(val: unknown): number {
  const num = Number(val);
  if (Number.isFinite(num) && ALLOWED_AUTOLOCK.has(num)) return num;
  return 1;
}

export async function getVaultPinStatus(
  userId: string
): Promise<VaultPinStatus> {
  const { vaultPinConfigs } = await getVaultCollections();
  const doc = await vaultPinConfigs.findOne({ ownerUserId: userId });

  const rawSess = await getSession().catch(() => null);
  const canResetPin = Boolean(
    rawSess?.pinResetFreshAt &&
      Date.now() - rawSess.pinResetFreshAt <= RESET_WINDOW_MS
  );

  if (!doc || !doc.pinHash || !doc.pinSalt) {
    return {
      hasPin: false,
      unlocked: false,
      autoLockMinutes: 1,
      failedAttempts: 0,
      lockedUntil: null,
      hasSecurityQuestions: false,
      securityQuestions: [],
      canResetPin,
      emailAlertsConfigured: isSseEmailConfigured(),
      emailAlertsEnabled: true,
    };
  }

  const pinVersion = Number(doc.pinVersion || 1);
  const autoLockMinutes = sanitizeAutoLockMinutes(doc.autoLockMinutes ?? 1);
  const failedAttempts = Number(doc.failedAttempts || 0);
  const lockedUntilDate = doc.lockedUntil
    ? new Date(doc.lockedUntil as string | Date)
    : null;
  const isCooldown = Boolean(
    lockedUntilDate && lockedUntilDate.getTime() > Date.now()
  );

  const cookieStore = await cookies();
  let token = cookieStore.get(PIN_COOKIE_NAME)?.value;
  if (!token) {
    try {
      token = (await headers()).get("x-vault-pin-token") || undefined;
    } catch {
      /* no request context */
    }
  }
  const unlocked = verifyPinUnlockToken(token, userId, pinVersion);

  const creds = Array.isArray(doc.webauthnCredentials)
    ? doc.webauthnCredentials
    : [];
  const rawQuestions: StoredSecurityQuestion[] = Array.isArray(
    doc.securityQuestions
  )
    ? (doc.securityQuestions as StoredSecurityQuestion[])
    : [];
  const questionTexts = rawQuestions
    .map((q) => String(q?.question || "").trim())
    .filter(Boolean);

  return {
    hasPin: true,
    unlocked,
    autoLockMinutes,
    failedAttempts,
    lockedUntil:
      isCooldown && lockedUntilDate ? lockedUntilDate.toISOString() : null,
    hasWebAuthn: creds.length > 0,
    webAuthnCount: creds.length,
    hasSecurityQuestions: questionTexts.length >= 2,
    securityQuestions: questionTexts,
    canResetPin,
    emailAlertsConfigured: isSseEmailConfigured(),
    emailAlertsEnabled: doc.emailAlertsEnabled !== false,
  };
}

export async function requireUnlockedVaultSession(req?: Request): Promise<
  | { ok: true; session: VaultUserSession }
  | { ok: false; response: NextResponse }
> {
  const session = await getVaultSession();
  if (!session) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      ),
    };
  }

  if (req) {
    const scopeCheck = await enforceVaultEndpointScope(req, session);
    if (!scopeCheck.ok) return scopeCheck;
  }

  const pinStatus = await getVaultPinStatus(session.userId);
  if (!pinStatus.hasPin || !pinStatus.unlocked) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: pinStatus.hasPin
            ? "Vault is locked. Enter your 6-digit Vault PIN to access your data."
            : "Set up a 6-digit Vault PIN before accessing your vault.",
          pinRequired: true,
          hasPin: pinStatus.hasPin,
          unlocked: false,
        },
        { status: 423, headers: { "Cache-Control": "no-store" } }
      ),
    };
  }

  return { ok: true, session };
}

export { MAX_FAILED_ATTEMPTS, LOCKOUT_MS, RESET_WINDOW_MS };

export async function nativePinTokenFor(params: {
  userId: string;
  pinVersion: number;
  autoLockMinutes: number;
}): Promise<string | undefined> {
  try {
    const h = await headers();
    if (h.get("x-sse-client") !== "native") return undefined;
  } catch {
    return undefined;
  }
  return signPinUnlockToken(params).token;
}

export const EMAIL_RESET_TTL_MINUTES = 15;
export const EMAIL_RESET_COOLDOWN_MS = 60 * 1000;
const MAX_EMAIL_RESET_CODE_ATTEMPTS = 5;

let pinResetTtlReady: Promise<void> | null = null;

async function ensurePinResetTtlIndex(): Promise<void> {
  if (!pinResetTtlReady) {
    pinResetTtlReady = (async () => {
      try {
        const { vaultPinResets } = await getVaultCollections();
        await vaultPinResets.createIndex(
          { expiresAt: 1 },
          { name: "vault_pin_resets_ttl", expireAfterSeconds: 0 }
        );
      } catch {
        /* ignore if index already exists */
      }
    })();
  }
  await pinResetTtlReady;
}

export function hashResetToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim(), "utf8").digest("hex");
}

export async function createEmailPinResetRecord(params: {
  ownerUserId: string;
  email: string;
}): Promise<
  | { ok: true; token: string; code: string; expiresAt: Date }
  | { ok: false; retryAfterSec: number }
> {
  await ensurePinResetTtlIndex();
  const { vaultPinResets } = await getVaultCollections();

  // Rate limit: max 1 reset email per 60s per account
  const latest = await vaultPinResets.findOne(
    { ownerUserId: params.ownerUserId },
    { sort: { createdAt: -1 } }
  );
  if (latest?.createdAt) {
    const elapsed = Date.now() - new Date(latest.createdAt as string | Date).getTime();
    if (elapsed < EMAIL_RESET_COOLDOWN_MS) {
      return {
        ok: false,
        retryAfterSec: Math.max(1, Math.ceil((EMAIL_RESET_COOLDOWN_MS - elapsed) / 1000)),
      };
    }
  }

  // Replace any older active reset tokens for this user
  await vaultPinResets.deleteMany({ ownerUserId: params.ownerUserId });

  const token = crypto.randomBytes(32).toString("base64url");
  const code = String(crypto.randomInt(100000, 1000000));
  const tokenHash = hashResetToken(token);
  const { hash: codeHash, salt: codeSalt } = hashVaultPin(code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EMAIL_RESET_TTL_MINUTES * 60 * 1000);

  await vaultPinResets.insertOne({
    ownerUserId: params.ownerUserId,
    email: params.email.trim().toLowerCase(),
    tokenHash,
    codeHash,
    codeSalt,
    attempts: 0,
    createdAt: now,
    expiresAt,
  });

  return { ok: true, token, code, expiresAt };
}

export async function inspectEmailPinResetToken(token: string): Promise<{
  valid: boolean;
  email?: string;
  expiresAt?: string;
}> {
  const clean = (token || "").trim();
  if (clean.length < 20) return { valid: false };
  await ensurePinResetTtlIndex();
  const { vaultPinResets } = await getVaultCollections();
  const doc = await vaultPinResets.findOne({ tokenHash: hashResetToken(clean) });
  if (!doc || new Date(doc.expiresAt as string | Date).getTime() <= Date.now()) {
    if (doc) await vaultPinResets.deleteOne({ _id: doc._id }).catch(() => {});
    return { valid: false };
  }
  return {
    valid: true,
    email: String(doc.email || ""),
    expiresAt: new Date(doc.expiresAt as string | Date).toISOString(),
  };
}

/**
 * Atomically consumes a URL token (single-use) and returns ownerUserId + email.
 */
export async function consumeEmailPinResetToken(token: string): Promise<
  | { ok: true; ownerUserId: string; email: string }
  | { ok: false; error: string }
> {
  const clean = (token || "").trim();
  if (clean.length < 20) {
    return { ok: false, error: "This PIN reset link is invalid or has expired." };
  }
  await ensurePinResetTtlIndex();
  const { vaultPinResets } = await getVaultCollections();
  const doc = await vaultPinResets.findOneAndDelete({
    tokenHash: hashResetToken(clean),
    expiresAt: { $gt: new Date() },
  });
  if (!doc) {
    return {
      ok: false,
      error: "This PIN reset link has expired or was already used. Request a new one from SSE Vault.",
    };
  }
  return {
    ok: true,
    ownerUserId: String(doc.ownerUserId),
    email: String(doc.email || ""),
  };
}

/**
 * Verifies & consumes a 6-digit email verification code for a signed-in user.
 */
export async function consumeEmailPinResetCode(params: {
  ownerUserId: string;
  code: string;
}): Promise<
  | { ok: true; email: string }
  | { ok: false; error: string }
> {
  await ensurePinResetTtlIndex();
  const { vaultPinResets } = await getVaultCollections();
  const doc = await vaultPinResets.findOne(
    { ownerUserId: params.ownerUserId, expiresAt: { $gt: new Date() } },
    { sort: { createdAt: -1 } }
  );
  if (!doc || !doc.codeHash || !doc.codeSalt) {
    return {
      ok: false,
      error: "Reset code expired or not requested yet. Tap Send Reset Email to get a fresh code.",
    };
  }

  const cleanCode = (params.code || "").replace(/\D/g, "").trim();
  const matched =
    cleanCode.length === 6 &&
    verifyVaultPinHash(cleanCode, String(doc.codeHash), String(doc.codeSalt));

  if (!matched) {
    const nextAttempts = Number(doc.attempts || 0) + 1;
    if (nextAttempts >= MAX_EMAIL_RESET_CODE_ATTEMPTS) {
      await vaultPinResets.deleteOne({ _id: doc._id }).catch(() => {});
      return {
        ok: false,
        error: "Too many wrong reset codes. This code has been invalidated — please request a new email.",
      };
    }
    await vaultPinResets.updateOne(
      { _id: doc._id },
      { $set: { attempts: nextAttempts } }
    );
    return {
      ok: false,
      error: `Incorrect email verification code. ${MAX_EMAIL_RESET_CODE_ATTEMPTS - nextAttempts} attempt(s) left.`,
    };
  }

  // Atomic delete so code cannot be replayed
  const deleted = await vaultPinResets.findOneAndDelete({ _id: doc._id });
  if (!deleted) {
    return { ok: false, error: "Reset code was already used." };
  }
  return { ok: true, email: String(doc.email || "") };
}
