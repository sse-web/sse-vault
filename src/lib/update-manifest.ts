import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";

export const PATCH_ALGORITHM_SSEDIFF_V1 = "ssediff-v1";
export const SIGNATURE_ALGORITHM_ED25519 = "ed25519";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface DifferentialPatchEntry {
  algorithm: string;
  formatVersion: number;
  baseVersion: string;
  baseVersionCode: number | null;
  baseApkSha256: string;
  targetVersion: string;
  targetVersionCode: number | null;
  targetApkSha256: string;
  patchFilename: string;
  patchUrl: string;
  patchSha256: string;
  patchSizeBytes: number;
  fullApkSizeBytes: number;
  savingsBytes: number;
  savingsPercent: number;
}

export interface AndroidUpdateBlock {
  packageId: string;
  targetVersion: string;
  targetVersionCode: number | null;
  minSupportedVersion: string | null;
  minSupportedAndroidSdk: number;
  mandatory: boolean;
  releaseNotes: string | null;
  releaseTimestamp: string;
  apk: {
    filename: string;
    url: string;
    sha256: string;
    sizeBytes: number;
    signingCertSha256: string | null;
  };
  aab: {
    filename: string;
    url: string;
    sha256: string;
    sizeBytes: number;
  } | null;
  patches: DifferentialPatchEntry[];
  compatibility: {
    supportedAlgorithms: string[];
    signingCertSha256: string | null;
    runtimeVersion: string | null;
    channel: string;
  };
}

export interface ManifestSignature {
  algorithm: string;
  keyId?: string;
  value: string;
}

export interface SignedReleaseManifest {
  schemaVersion: number;
  product: string;
  release: {
    version: string;
    tag: string;
    date: string;
    channel: string;
    commit: string;
    type: "native" | "ota";
    notes: { url: string; sha256: string | null };
    runUrl: string | null;
  };
  artifacts: Array<{
    platform: string;
    kind: string;
    filename: string | null;
    sha256: string | null;
    sizeBytes: number | null;
    minSupportedVersion: string | null;
    runtimeVersion: string | null;
    downloadUrl: string | null;
    updateGroupId?: string;
    updateId?: string | null;
  }>;
  androidUpdate?: AndroidUpdateBlock;
  signature?: ManifestSignature;
}

export interface ClientUpdateContext {
  currentVersion: string;
  currentVersionCode?: number | null;
  baseApkSha256?: string | null;
  signingCertSha256?: string | null;
  packageId?: string | null;
  androidSdk?: number | null;
  supportedAlgorithms?: string[];
}

export interface AndroidUpdatePlan {
  updateAvailable: boolean;
  mode: "up-to-date" | "patch" | "full-apk" | "incompatible";
  mandatory: boolean;
  currentVersion: string;
  targetVersion: string;
  targetVersionCode: number | null;
  minSupportedVersion: string | null;
  minSupportedAndroidSdk: number;
  fullApkUrl: string | null;
  fullApkSha256: string | null;
  fullApkSizeBytes: number | null;
  patch: DifferentialPatchEntry | null;
  fallbackReason: string | null;
  releaseNotes: string | null;
  releaseTimestamp: string | null;
  signingCertSha256: string | null;
}

export function compareSemverVersions(a: string, b: string): number {
  const parse = (v: string) =>
    String(v || "0.0.0")
      .replace(/^v/i, "")
      .split(/[-+]/)[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/** Deterministic canonical JSON identical to scripts/release/manifest-sign.mjs. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}";
}

function loadPublicKey(input: string) {
  const raw = input.trim();
  if (raw.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey({ key: raw, format: "pem" });
  }
  const decoded = Buffer.from(raw, "base64");
  const utf8 = decoded.toString("utf8");
  if (utf8.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey({ key: utf8, format: "pem" });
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

export function verifySignedManifest(
  manifest: SignedReleaseManifest,
  publicKeyInput: string
): { valid: boolean; reason?: string; keyId?: string } {
  if (!manifest?.signature?.value) {
    return { valid: false, reason: "Manifest signature is missing" };
  }
  if (manifest.signature.algorithm !== SIGNATURE_ALGORITHM_ED25519) {
    return { valid: false, reason: `Unsupported signature algorithm: ${manifest.signature.algorithm}` };
  }
  try {
    const pubKey = loadPublicKey(publicKeyInput);
    const spki = pubKey.export({ type: "spki", format: "der" }) as Buffer;
    const rawPub = spki.subarray(spki.length - 32);
    const expectedKeyId = createHash("sha256").update(rawPub).digest("hex").slice(0, 16);
    if (manifest.signature.keyId && manifest.signature.keyId !== expectedKeyId) {
      return { valid: false, reason: "Manifest keyId mismatch" };
    }
    const copy: Record<string, unknown> = { ...manifest };
    delete copy.signature;
    const payload = Buffer.from(canonicalJson(copy), "utf8");
    const sigBytes = Buffer.from(manifest.signature.value, "base64");
    if (sigBytes.length !== 64) {
      return { valid: false, reason: "Invalid Ed25519 signature length" };
    }
    const ok = cryptoVerify(null, payload, pubKey, sigBytes);
    return ok ? { valid: true, keyId: expectedKeyId } : { valid: false, reason: "Signature mismatch" };
  } catch (e) {
    return { valid: false, reason: (e as Error).message };
  }
}

/**
 * Determine whether a client should apply a differential patch, fall back to a full APK,
 * or stay up to date. Every compatibility condition from the spec is checked explicitly.
 */
export function resolveAndroidUpdatePlan(
  manifest: SignedReleaseManifest,
  client: ClientUpdateContext
): AndroidUpdatePlan {
  const au = manifest.androidUpdate;
  const apkArt = manifest.artifacts.find((a) => a.platform === "android" && a.kind === "apk");
  const targetVersion = au?.targetVersion || manifest.release.version;
  const targetVersionCode = au?.targetVersionCode ?? null;
  const minSupportedVersion = au?.minSupportedVersion ?? apkArt?.minSupportedVersion ?? null;
  const minSupportedAndroidSdk = au?.minSupportedAndroidSdk ?? 24;
  const fullApkUrl = au?.apk?.url || apkArt?.downloadUrl || null;
  const fullApkSha256 = au?.apk?.sha256 || apkArt?.sha256 || null;
  const fullApkSizeBytes = au?.apk?.sizeBytes ?? apkArt?.sizeBytes ?? null;
  const targetCert = (au?.apk?.signingCertSha256 || au?.compatibility?.signingCertSha256 || "")
    .trim()
    .toLowerCase() || null;

  const isBelowMin = Boolean(
    minSupportedVersion && compareSemverVersions(client.currentVersion, minSupportedVersion) < 0
  );
  const mandatory = Boolean(au?.mandatory || isBelowMin);

  const isNewer =
    compareSemverVersions(targetVersion, client.currentVersion) > 0 ||
    (targetVersionCode != null &&
      client.currentVersionCode != null &&
      targetVersionCode > client.currentVersionCode &&
      compareSemverVersions(targetVersion, client.currentVersion) >= 0);

  if (!isNewer) {
    return {
      updateAvailable: false,
      mode: "up-to-date",
      mandatory: false,
      currentVersion: client.currentVersion,
      targetVersion,
      targetVersionCode,
      minSupportedVersion,
      minSupportedAndroidSdk,
      fullApkUrl,
      fullApkSha256,
      fullApkSizeBytes,
      patch: null,
      fallbackReason: null,
      releaseNotes: au?.releaseNotes || null,
      releaseTimestamp: au?.releaseTimestamp || manifest.release.date || null,
      signingCertSha256: targetCert,
    };
  }

  if (client.androidSdk != null && client.androidSdk < minSupportedAndroidSdk) {
    return {
      updateAvailable: false,
      mode: "incompatible",
      mandatory: false,
      currentVersion: client.currentVersion,
      targetVersion,
      targetVersionCode,
      minSupportedVersion,
      minSupportedAndroidSdk,
      fullApkUrl,
      fullApkSha256,
      fullApkSizeBytes,
      patch: null,
      fallbackReason: `Requires Android API ${minSupportedAndroidSdk}+ (device is API ${client.androidSdk}).`,
      releaseNotes: au?.releaseNotes || null,
      releaseTimestamp: au?.releaseTimestamp || manifest.release.date || null,
      signingCertSha256: targetCert,
    };
  }

  const fullFallback = (reason: string): AndroidUpdatePlan => ({
    updateAvailable: true,
    mode: "full-apk",
    mandatory,
    currentVersion: client.currentVersion,
    targetVersion,
    targetVersionCode,
    minSupportedVersion,
    minSupportedAndroidSdk,
    fullApkUrl,
    fullApkSha256,
    fullApkSizeBytes,
    patch: null,
    fallbackReason: reason,
    releaseNotes: au?.releaseNotes || null,
    releaseTimestamp: au?.releaseTimestamp || manifest.release.date || null,
    signingCertSha256: targetCert,
  });

  if (!au || !Array.isArray(au.patches) || au.patches.length === 0) {
    return fullFallback("No differential patch is published for this release.");
  }

  const incompatible = (reason: string): AndroidUpdatePlan => ({
    updateAvailable: false,
    mode: "incompatible",
    mandatory: false,
    currentVersion: client.currentVersion,
    targetVersion,
    targetVersionCode,
    minSupportedVersion,
    minSupportedAndroidSdk,
    fullApkUrl,
    fullApkSha256,
    fullApkSizeBytes,
    patch: null,
    fallbackReason: reason,
    releaseNotes: au?.releaseNotes || null,
    releaseTimestamp: au?.releaseTimestamp || manifest.release.date || null,
    signingCertSha256: targetCert,
  });

  if (client.packageId && au.packageId && client.packageId !== au.packageId) {
    return incompatible(`Package ID mismatch (${client.packageId} != ${au.packageId}).`);
  }

  const clientCert = (client.signingCertSha256 || "").trim().toLowerCase() || null;
  if (targetCert && clientCert && targetCert !== clientCert) {
    return incompatible("Signing certificate mismatch between installed app and target release.");
  }

  const supportedAlgs =
    client.supportedAlgorithms && client.supportedAlgorithms.length > 0
      ? client.supportedAlgorithms
      : [PATCH_ALGORITHM_SSEDIFF_V1];

  const candidateByVersion = au.patches.find(
    (p) => compareSemverVersions(p.baseVersion, client.currentVersion) === 0
  );
  if (!candidateByVersion) {
    return fullFallback(`No differential patch matches installed base version v${client.currentVersion}.`);
  }

  if (!supportedAlgs.includes(candidateByVersion.algorithm)) {
    return fullFallback(`Patch algorithm ${candidateByVersion.algorithm} is not supported by this client.`);
  }

  const clientBaseSha = (client.baseApkSha256 || "").trim().toLowerCase() || null;
  if (!clientBaseSha) {
    return fullFallback("Installed base APK SHA-256 was not provided for patch verification.");
  }
  if (clientBaseSha !== candidateByVersion.baseApkSha256.toLowerCase()) {
    return fullFallback("Installed base APK SHA-256 does not match the patch base APK.");
  }

  return {
    updateAvailable: true,
    mode: "patch",
    mandatory,
    currentVersion: client.currentVersion,
    targetVersion,
    targetVersionCode,
    minSupportedVersion,
    minSupportedAndroidSdk,
    fullApkUrl,
    fullApkSha256,
    fullApkSizeBytes,
    patch: candidateByVersion,
    fallbackReason: null,
    releaseNotes: au.releaseNotes || null,
    releaseTimestamp: au.releaseTimestamp || manifest.release.date || null,
    signingCertSha256: targetCert,
  };
}
