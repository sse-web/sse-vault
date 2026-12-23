import crypto from "crypto";
import { getAppBaseUrl } from "./auth";

export interface StoredWebAuthnCredential {
  credentialId: string;
  publicKeySpkiBase64: string;
  algorithm: number;
  label: string;
  createdAt: string;
  /** Optional metadata (absent on credentials registered before Phase 2). */
  lastUsedAt?: string | null;
  useCount?: number;
  /** Last authenticator signature counter seen (0 for authenticators that do not count). */
  signCount?: number;
  attachment?: "platform" | "cross-platform" | null;
  transports?: string[];
  /** Device label of the SSE Vault session that registered it. */
  createdFrom?: string | null;
}

export const WEBAUTHN_CHALLENGE_COOKIE = "sse_vault_webauthn_ch";

export function getRpIdFromRequest(req: Request): string {
  try {
    const host = new URL(req.url).hostname;
    if (host) return host;
  } catch {
    /* fallback */
  }
  try {
    return new URL(getAppBaseUrl()).hostname;
  } catch {
    return "localhost";
  }
}

export function getExpectedOriginFromRequest(req: Request): string {
  const originHeader = req.headers.get("origin");
  if (originHeader && /^https?:\/\//i.test(originHeader)) {
    return originHeader.replace(/\/+$/, "");
  }
  return getAppBaseUrl();
}

export function createWebAuthnChallenge(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function verifyWebAuthnAssertion(params: {
  credential: StoredWebAuthnCredential;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  clientDataJSONBase64Url: string;
  authenticatorDataBase64Url: string;
  signatureBase64Url: string;
}): boolean {
  try {
    const clientDataBuf = Buffer.from(params.clientDataJSONBase64Url, "base64url");
    const clientData = JSON.parse(clientDataBuf.toString("utf8")) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };

    if (clientData.type !== "webauthn.get") return false;
    if (clientData.challenge !== params.expectedChallenge) return false;
    if (
      !clientData.origin ||
      clientData.origin.replace(/\/+$/, "") !== params.expectedOrigin
    ) {
      return false;
    }

    const authData = Buffer.from(params.authenticatorDataBase64Url, "base64url");
    if (authData.length < 37) return false;

    const rpIdHash = authData.subarray(0, 32);
    const expectedRpIdHash = crypto
      .createHash("sha256")
      .update(params.expectedRpId, "utf8")
      .digest();
    if (!crypto.timingSafeEqual(rpIdHash, expectedRpIdHash)) return false;

    if ((authData[32] & 0x01) === 0) return false;

    const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();
    const signedData = Buffer.concat([authData, clientDataHash]);
    const signature = Buffer.from(params.signatureBase64Url, "base64url");

    const publicKey = crypto.createPublicKey({
      key: Buffer.from(params.credential.publicKeySpkiBase64, "base64"),
      format: "der",
      type: "spki",
    });

    return crypto.verify("sha256", signedData, publicKey, signature);
  } catch {
    return false;
  }
}

/** Stable, opaque public id for a credential (the raw credential id is not exposed in lists). */
export function passkeyPublicId(credentialId: string): string {
  return crypto.createHash("sha256").update(`passkey:${credentialId}`, "utf8").digest("hex").slice(0, 24);
}

export function isValidPasskeyPublicId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{24}$/.test(id);
}

export function algorithmName(alg: number): string {
  if (alg === -7) return "ES256 (ECDSA P-256)";
  if (alg === -257) return "RS256 (RSA)";
  if (alg === -8) return "EdDSA";
  return `COSE ${alg}`;
}

export interface PasskeyDTO {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  attachment: "platform" | "cross-platform" | null;
  transports: string[];
  algorithm: string;
  createdFrom: string | null;
}

/** Public view: never includes the public key or raw credential id. */
export function toPasskeyDTO(c: StoredWebAuthnCredential): PasskeyDTO {
  return {
    id: passkeyPublicId(c.credentialId),
    label: c.label,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt ?? null,
    useCount: c.useCount ?? 0,
    attachment: c.attachment ?? null,
    transports: Array.isArray(c.transports) ? c.transports.slice(0, 6) : [],
    algorithm: algorithmName(c.algorithm),
    createdFrom: c.createdFrom ?? null,
  };
}

/** Signature counter from authenticatorData (bytes 33-36, big endian). */
export function readSignCount(authenticatorDataBase64Url: string): number | null {
  try {
    const buf = Buffer.from(authenticatorDataBase64Url, "base64url");
    if (buf.length < 37) return null;
    return buf.readUInt32BE(33);
  } catch {
    return null;
  }
}

/**
 * Cloned-authenticator heuristic (WebAuthn L2 7.2 step 21). Authenticators that
 * never count (synced passkeys, many platform authenticators) always report 0,
 * so a 0 -> 0 sequence is fine. Anything that fails to increase once counting
 * has started is rejected.
 */
export function signCountRegressed(stored: number, received: number): boolean {
  if (stored === 0 && received === 0) return false;
  return received <= stored;
}
