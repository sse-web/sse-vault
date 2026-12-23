#!/usr/bin/env node
/**
 * Ed25519 manifest signing and verification for SSE Vault releases.
 *
 * Uses Node.js built-in crypto (zero external dependencies) with deterministic
 * canonical JSON serialization so Node.js, the Next.js backend, and the Android
 * Kotlin verifier produce identical byte payloads.
 *
 *   node scripts/release/manifest-sign.mjs keygen
 *   node scripts/release/manifest-sign.mjs sign --manifest release-manifest.json [--out release-manifest.json]
 *   node scripts/release/manifest-sign.mjs verify --manifest release-manifest.json --public-key <base64-or-pem>
 *
 * Private key is read from --private-key-env (default: MANIFEST_SIGNING_PRIVATE_KEY)
 * or --private-key-file, never logged.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib.mjs";

export const SIGNATURE_ALGORITHM = "ed25519";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Deterministic canonical JSON (sorted object keys recursively, no whitespace). */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

/** Return a shallow copy of the manifest without the `signature` field. */
export function unsignedManifestPayload(manifest) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Manifest must be a JSON object");
  }
  const copy = { ...manifest };
  delete copy.signature;
  return copy;
}

export function canonicalManifestBytes(manifest) {
  return Buffer.from(canonicalJson(unsignedManifestPayload(manifest)), "utf8");
}

/** Parse a private key from PEM, base64-encoded PEM, base64 DER (PKCS8), or raw 32-byte base64. */
export function loadEd25519PrivateKey(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Ed25519 private key is empty");
  if (raw.includes("BEGIN PRIVATE KEY")) {
    return createPrivateKey({ key: raw, format: "pem" });
  }
  const decoded = Buffer.from(raw, "base64");
  const asUtf8 = decoded.toString("utf8");
  if (asUtf8.includes("BEGIN PRIVATE KEY")) {
    return createPrivateKey({ key: asUtf8, format: "pem" });
  }
  if (decoded.length === 32) {
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded]),
      format: "der",
      type: "pkcs8",
    });
  }
  return createPrivateKey({ key: decoded, format: "der", type: "pkcs8" });
}

/** Parse a public key from PEM, base64-encoded PEM, base64 DER (SPKI), or raw 32-byte base64. */
export function loadEd25519PublicKey(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Ed25519 public key is empty");
  if (raw.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey({ key: raw, format: "pem" });
  }
  const decoded = Buffer.from(raw, "base64");
  const asUtf8 = decoded.toString("utf8");
  if (asUtf8.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey({ key: asUtf8, format: "pem" });
  }
  if (decoded.length === 32) {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]),
      format: "der",
      type: "spki",
    });
  }
  return createPublicKey({ key: decoded, format: "der", type: "spki" });
}

/** Extract the raw 32-byte Ed25519 public key bytes from a KeyObject. */
export function exportRawPublicKey(publicKeyObj) {
  const spki = publicKeyObj.export({ type: "spki", format: "der" });
  if (spki.length < 32) throw new Error("Invalid Ed25519 SPKI public key");
  return Buffer.from(spki.subarray(spki.length - 32));
}

export function computeKeyId(publicKeyObj) {
  const raw = exportRawPublicKey(publicKeyObj);
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/** Generate a fresh Ed25519 key pair for manifest signing (separate from APK keystore). */
export function generateEd25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = exportRawPublicKey(publicKey);
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const rawPriv = Buffer.from(pkcs8.subarray(pkcs8.length - 32));
  return {
    keyId: computeKeyId(publicKey),
    publicKeyBase64: rawPub.toString("base64"),
    privateKeyBase64: rawPriv.toString("base64"),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

/** Return a new manifest object with a detached-compatible embedded `signature` field. */
export function signManifest(manifest, privateKeyInput) {
  const privKey = loadEd25519PrivateKey(privateKeyInput);
  const pubKey = createPublicKey(privKey);
  const payload = canonicalManifestBytes(manifest);
  const sig = cryptoSign(null, payload, privKey);
  return {
    ...unsignedManifestPayload(manifest),
    signature: {
      algorithm: SIGNATURE_ALGORITHM,
      keyId: computeKeyId(pubKey),
      value: sig.toString("base64"),
    },
  };
}

/** Verify an embedded Ed25519 manifest signature against a trusted public key. */
export function verifyManifestSignature(manifest, publicKeyInput) {
  if (!manifest || typeof manifest !== "object") {
    return { valid: false, reason: "Manifest is not an object" };
  }
  const sig = manifest.signature;
  if (!sig || typeof sig !== "object") {
    return { valid: false, reason: "Manifest signature is missing" };
  }
  if (sig.algorithm !== SIGNATURE_ALGORITHM) {
    return { valid: false, reason: `Unsupported signature algorithm: ${sig.algorithm}` };
  }
  if (typeof sig.value !== "string" || !sig.value) {
    return { valid: false, reason: "Manifest signature value is missing" };
  }
  try {
    const pubKey = loadEd25519PublicKey(publicKeyInput);
    const expectedKeyId = computeKeyId(pubKey);
    if (sig.keyId && sig.keyId !== expectedKeyId) {
      return { valid: false, reason: `Manifest keyId mismatch (got ${sig.keyId}, expected ${expectedKeyId})` };
    }
    const sigBytes = Buffer.from(sig.value, "base64");
    if (sigBytes.length !== 64) {
      return { valid: false, reason: `Invalid Ed25519 signature length (${sigBytes.length} bytes)` };
    }
    const payload = canonicalManifestBytes(manifest);
    const ok = cryptoVerify(null, payload, pubKey, sigBytes);
    return ok ? { valid: true, keyId: expectedKeyId } : { valid: false, reason: "Ed25519 signature verification failed" };
  } catch (e) {
    return { valid: false, reason: `Signature verification error: ${e.message}` };
  }
}

/* ------------------------------------ CLI ------------------------------------ */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (cmd === "keygen") {
    const kp = generateEd25519KeyPair();
    console.log(JSON.stringify({
      keyId: kp.keyId,
      publicKeyBase64: kp.publicKeyBase64,
      privateKeyBase64: kp.privateKeyBase64,
    }, null, 2));
    return;
  }

  if (cmd === "sign") {
    if (!args.manifest) {
      console.error("Missing --manifest <path>");
      process.exit(2);
    }
    const envName = args["private-key-env"] || "MANIFEST_SIGNING_PRIVATE_KEY";
    const keyInput = args["private-key-file"]
      ? readFileSync(args["private-key-file"], "utf8")
      : process.env[envName];
    if (!keyInput) {
      console.error(`Missing signing key (set ${envName} or pass --private-key-file)`);
      process.exit(1);
    }
    const manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
    const signed = signManifest(manifest, keyInput);
    const outPath = args.out || args.manifest;
    writeFileSync(outPath, JSON.stringify(signed, null, 2) + "\n");
    console.log(`Signed ${outPath} with Ed25519 (keyId=${signed.signature.keyId}).`);
    return;
  }

  if (cmd === "verify") {
    if (!args.manifest) {
      console.error("Missing --manifest <path>");
      process.exit(2);
    }
    const envName = args["public-key-env"] || "MANIFEST_SIGNING_PUBLIC_KEY";
    const pubInput = args["public-key"]
      || (args["public-key-file"] ? readFileSync(args["public-key-file"], "utf8") : process.env[envName]);
    if (!pubInput) {
      console.error(`Missing public key (pass --public-key, --public-key-file, or set ${envName})`);
      process.exit(1);
    }
    const manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
    const res = verifyManifestSignature(manifest, pubInput);
    if (!res.valid) {
      console.error(`Manifest signature verification FAILED: ${res.reason}`);
      process.exit(1);
    }
    console.log(`Manifest signature verified (algorithm=${SIGNATURE_ALGORITHM}, keyId=${res.keyId}).`);
    return;
  }

  console.error("Usage: manifest-sign.mjs keygen|sign|verify ...");
  process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
