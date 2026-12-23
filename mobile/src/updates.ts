import * as Application from "expo-application";
import { Platform } from "react-native";
import {
  API_BASE,
  APP_VERSION,
  GITHUB_REPO,
  MANIFEST_PUBLIC_KEY,
} from "./config";
import {
  getInstalledAppInfo,
  hasDifferentialPatchSupport,
  verifyManifestSignatureNative,
  type InstalledAppInfo,
} from "./updater-native";

export interface DifferentialPatchInfo {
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

export interface UpdateInfo {
  version: string;
  versionCode: number | null;
  apkUrl: string | null;
  apkSha256: string | null;
  pageUrl: string;
  sizeBytes: number | null;
  notes: string | null;
  releaseTimestamp: string | null;
  mandatory: boolean;
  minSupportedVersion: string | null;
  minSupportedAndroidSdk: number;
  signingCertSha256: string | null;
  manifestVerified: boolean;
  mode: "patch" | "full-apk" | "incompatible";
  fallbackReason: string | null;
  patch: DifferentialPatchInfo | null;
  rollbackNote: string | null;
}

export interface CheckForUpdateResult {
  latest: UpdateInfo | null;
  hasUpdate: boolean;
  error?: string | null;
}

const SUPPORTED_PATCH_ALGORITHM = "ssediff-v1";

const parts = (v: string) =>
  v
    .replace(/^v/i, "")
    // Ignore pre-release / build suffixes ("2.4.0-beta.1", "2.4.0+7") so they
    // are never mistaken for an extra version segment.
    .split(/[-+]/)[0]
    .split(".")
    .map((n) => parseInt(n, 10) || 0);

export function isNewerVersion(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const currentVersion = () =>
  Application.nativeApplicationVersion || APP_VERSION;

/**
 * Deterministic canonical JSON identical to `scripts/release/manifest-sign.mjs`
 * and `src/lib/update-manifest.ts`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

function resolveDownloadUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const full = trimmed.startsWith("/") ? `${API_BASE}${trimmed}` : trimmed;
  // Security: enforce HTTPS for all remote update binaries.
  if (full.startsWith("https://")) return full;
  if (full.startsWith("http://") && API_BASE.startsWith("http://")) return full;
  return null;
}

async function verifyManifestIfConfigured(
  manifest: Record<string, unknown> | null
): Promise<{ ok: boolean; verified: boolean; reason?: string }> {
  if (!manifest) {
    if (MANIFEST_PUBLIC_KEY) {
      return {
        ok: false,
        verified: false,
        reason: "Signed update manifest is missing.",
      };
    }
    return { ok: true, verified: false };
  }

  const sig = manifest.signature as
    | { algorithm?: string; value?: string }
    | undefined;

  if (!MANIFEST_PUBLIC_KEY) {
    // Public key not embedded in this dev/local build — allow unsigned inspection.
    return { ok: true, verified: false };
  }

  if (!sig || sig.algorithm !== "ed25519" || typeof sig.value !== "string" || !sig.value) {
    return {
      ok: false,
      verified: false,
      reason: "Update manifest signature is missing or uses an unsupported algorithm.",
    };
  }

  const payload = { ...manifest };
  delete payload.signature;
  const valid = await verifyManifestSignatureNative(
    canonicalJson(payload),
    sig.value,
    MANIFEST_PUBLIC_KEY
  );
  if (!valid) {
    return {
      ok: false,
      verified: false,
      reason: "Update manifest signature verification failed.",
    };
  }
  return { ok: true, verified: true };
}

function validatePatchLocally(
  patch: DifferentialPatchInfo | null,
  installed: InstalledAppInfo | null,
  expectedCert: string | null
): { eligible: boolean; reason: string | null } {
  if (!patch) return { eligible: false, reason: null };
  if (!hasDifferentialPatchSupport()) {
    return { eligible: false, reason: "Differential patcher is unavailable in this build." };
  }
  if (patch.algorithm !== SUPPORTED_PATCH_ALGORITHM) {
    return { eligible: false, reason: `Unsupported patch algorithm (${patch.algorithm}).` };
  }
  if (!resolveDownloadUrl(patch.patchUrl)) {
    return { eligible: false, reason: "Patch download URL is not a secure HTTPS URL." };
  }
  if (installed) {
    if (patch.baseVersion && installed.versionName && patch.baseVersion !== installed.versionName) {
      return {
        eligible: false,
        reason: `Installed version v${installed.versionName} does not match patch base v${patch.baseVersion}.`,
      };
    }
    if (
      patch.baseApkSha256 &&
      installed.apkSha256 &&
      patch.baseApkSha256.toLowerCase() !== installed.apkSha256.toLowerCase()
    ) {
      return {
        eligible: false,
        reason: "Installed APK hash does not match patch base.",
      };
    }
    if (
      expectedCert &&
      installed.signingCertSha256 &&
      expectedCert.toLowerCase() !== installed.signingCertSha256.toLowerCase()
    ) {
      return {
        eligible: false,
        reason: "Signing certificate does not match the installed app.",
      };
    }
  }
  return { eligible: true, reason: null };
}

export async function checkForUpdate(): Promise<CheckForUpdateResult> {
  const installed = Platform.OS === "android" ? await getInstalledAppInfo() : null;
  const installedVersion = installed?.versionName || currentVersion();

  // 1. Prefer SSE Vault self-hosted backend (serves signed manifest + differential plan)
  try {
    const params = new URLSearchParams();
    params.set("currentVersion", installedVersion);
    if (installed?.versionCode) params.set("currentVersionCode", String(installed.versionCode));
    if (installed?.apkSha256) params.set("baseApkSha256", installed.apkSha256);
    if (installed?.signingCertSha256) {
      params.set("signingCertSha256", installed.signingCertSha256);
    }
    if (installed?.packageName) params.set("packageId", installed.packageName);
    if (installed?.androidSdk) params.set("androidSdk", String(installed.androidSdk));
    if (hasDifferentialPatchSupport()) {
      params.set("supportedAlgorithms", SUPPORTED_PATCH_ALGORITHM);
    }

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(`${API_BASE}/api/apk/latest?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
    });
    clearTimeout(t);

    if (res.ok) {
      const data = await res.json();
      const rel = data?.release;
      const manifest = (data?.manifest ?? null) as Record<string, unknown> | null;
      const plan = data?.updatePlan ?? null;
      const rollbackNote =
        typeof data?.availability?.rollbackNote === "string"
          ? data.availability.rollbackNote
          : null;

      const sigCheck = await verifyManifestIfConfigured(manifest);
      if (!sigCheck.ok) {
        return {
          latest: null,
          hasUpdate: false,
          error: sigCheck.reason || "Untrusted update manifest rejected.",
        };
      }

      const androidUpdate = (manifest?.androidUpdate ?? null) as Record<string, unknown> | null;
      const targetVersion = String(
        plan?.targetVersion || androidUpdate?.targetVersion || rel?.version || ""
      ).trim();

      if (targetVersion) {
        const apkObj = (androidUpdate?.apk ?? null) as Record<string, unknown> | null;
        const resolvedApk = resolveDownloadUrl(
          plan?.fullApkUrl || (apkObj?.url as string | undefined) || rel?.apkUrl
        );
        const apkSize =
          typeof plan?.fullApkSizeBytes === "number"
            ? plan.fullApkSizeBytes
            : typeof apkObj?.sizeBytes === "number"
              ? (apkObj.sizeBytes as number)
              : typeof rel?.apkSizeBytes === "number"
                ? rel.apkSizeBytes
                : null;
        const apkSha256 =
          (typeof plan?.fullApkSha256 === "string" && plan.fullApkSha256) ||
          (typeof apkObj?.sha256 === "string" && (apkObj.sha256 as string)) ||
          null;
        const signingCertSha256 =
          (typeof plan?.signingCertSha256 === "string" && plan.signingCertSha256) ||
          (typeof apkObj?.signingCertSha256 === "string" && (apkObj.signingCertSha256 as string)) ||
          null;

        const rawPatch = (plan?.patch ?? null) as DifferentialPatchInfo | null;
        const resolvedPatch: DifferentialPatchInfo | null = rawPatch
          ? {
              ...rawPatch,
              patchUrl: resolveDownloadUrl(rawPatch.patchUrl) || "",
            }
          : null;

        const localPatchCheck = validatePatchLocally(
          resolvedPatch,
          installed,
          signingCertSha256
        );

        let mode: UpdateInfo["mode"] = "full-apk";
        let fallbackReason: string | null = plan?.fallbackReason || null;
        let activePatch: DifferentialPatchInfo | null = null;

        if (plan?.mode === "incompatible") {
          mode = "incompatible";
        } else if (resolvedPatch && localPatchCheck.eligible) {
          mode = "patch";
          activePatch = resolvedPatch;
          fallbackReason = null;
        } else if (resolvedPatch && !localPatchCheck.eligible) {
          mode = "full-apk";
          fallbackReason = localPatchCheck.reason || fallbackReason;
        }

        const latest: UpdateInfo = {
          version: targetVersion,
          versionCode:
            typeof plan?.targetVersionCode === "number"
              ? plan.targetVersionCode
              : typeof androidUpdate?.targetVersionCode === "number"
                ? (androidUpdate.targetVersionCode as number)
                : null,
          apkUrl: resolvedApk,
          apkSha256,
          pageUrl: `${API_BASE}/apk`,
          sizeBytes: apkSize,
          notes: plan?.releaseNotes || rel?.changelog || null,
          releaseTimestamp: plan?.releaseTimestamp || rel?.publishedAt || null,
          mandatory: Boolean(plan?.mandatory || androidUpdate?.mandatory),
          minSupportedVersion: plan?.minSupportedVersion || null,
          minSupportedAndroidSdk:
            typeof plan?.minSupportedAndroidSdk === "number"
              ? plan.minSupportedAndroidSdk
              : 24,
          signingCertSha256,
          manifestVerified: sigCheck.verified,
          mode,
          fallbackReason,
          patch: activePatch,
          rollbackNote,
        };

        const hasNewer =
          typeof plan?.updateAvailable === "boolean"
            ? plan.updateAvailable
            : isNewerVersion(latest.version, installedVersion);

        return {
          latest,
          hasUpdate: hasNewer && mode !== "incompatible",
          error: mode === "incompatible" ? fallbackReason : null,
        };
      }
    }
  } catch {
    // Fallback to public GitHub API below when manifest pinning is not enforced
  }

  if (MANIFEST_PUBLIC_KEY) {
    return {
      latest: null,
      hasUpdate: false,
      error: "Could not reach the SSE Vault signed update server.",
    };
  }

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      {
        headers: { Accept: "application/vnd.github+json" },
        signal: ctrl.signal,
      }
    );
    clearTimeout(t);
    if (!res.ok) return { latest: null, hasUpdate: false };
    const r = await res.json();
    const version = String(r.tag_name || "").replace(/^v/i, "");
    if (!version) return { latest: null, hasUpdate: false };
    const apk = (
      (r.assets || []) as Array<{
        name?: string;
        browser_download_url?: string;
        size?: number;
      }>
    ).find((a) => String(a.name || "").toLowerCase().endsWith(".apk"));
    const latest: UpdateInfo = {
      version,
      versionCode: null,
      apkUrl: resolveDownloadUrl(apk?.browser_download_url || null),
      apkSha256: null,
      pageUrl: r.html_url || `https://github.com/${GITHUB_REPO}/releases`,
      sizeBytes: typeof apk?.size === "number" ? apk.size : null,
      notes: r.body || null,
      releaseTimestamp: r.published_at || null,
      mandatory: false,
      minSupportedVersion: null,
      minSupportedAndroidSdk: 24,
      signingCertSha256: null,
      manifestVerified: false,
      mode: "full-apk",
      fallbackReason: null,
      patch: null,
      rollbackNote: null,
    };
    return { latest, hasUpdate: isNewerVersion(version, installedVersion) };
  } catch {
    return { latest: null, hasUpdate: false };
  }
}
