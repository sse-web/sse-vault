import { NativeEventEmitter, NativeModules, Platform } from "react-native";

export interface InstalledAppInfo {
  packageName: string;
  versionName: string;
  versionCode: number;
  sourceDir: string;
  apkSha256: string;
  signingCertSha256: string;
  androidSdk: number;
}

export interface PatchApplyResult {
  ok: boolean;
  outputPath: string;
  targetSha256: string;
  sizeBytes: number;
  signingCertSha256: string;
  versionName: string;
  versionCode: number;
}

export interface ApkVerifyResult {
  valid: boolean;
  packageName: string;
  versionName: string;
  versionCode: number;
  sha256: string;
  signingCertSha256: string;
  certMatchesInstalled: boolean;
  isNewerThanInstalled: boolean;
  reason: string | null;
}

export interface PatchProgressEvent {
  phase: "verifying_patch" | "verifying_base" | "patching" | "verifying_target" | "verifying_apk" | "verified";
  progress: number;
}

interface SseUpdaterNative {
  getInstalledAppInfo?(): Promise<InstalledAppInfo>;
  verifyManifestSignature?(
    canonicalPayloadJson: string,
    signatureBase64: string,
    publicKeyBase64: string
  ): Promise<boolean>;
  applyDifferentialPatch?(
    patchPath: string,
    outputApkPath: string,
    expectedBaseSha256: string | null,
    expectedPatchSha256: string | null,
    expectedTargetSha256: string | null
  ): Promise<PatchApplyResult>;
  verifyApkFile?(filePath: string, expectedSha256: string | null): Promise<ApkVerifyResult>;
  canInstallPackages(): Promise<boolean>;
  openInstallPermissionSettings(): Promise<boolean>;
  installApk(filePath: string): Promise<boolean>;
  addListener?(eventName: string): void;
  removeListeners?(count: number): void;
}

const nativeMod: SseUpdaterNative | null =
  Platform.OS === "android" && NativeModules?.SseUpdater
    ? (NativeModules.SseUpdater as SseUpdaterNative)
    : null;

export function hasNativeApkInstaller(): boolean {
  return Boolean(nativeMod);
}

export function hasDifferentialPatchSupport(): boolean {
  return Boolean(nativeMod && typeof nativeMod.applyDifferentialPatch === "function");
}

export async function getInstalledAppInfo(): Promise<InstalledAppInfo | null> {
  if (!nativeMod || typeof nativeMod.getInstalledAppInfo !== "function") return null;
  try {
    return await nativeMod.getInstalledAppInfo();
  } catch {
    return null;
  }
}

export async function verifyManifestSignatureNative(
  canonicalPayloadJson: string,
  signatureBase64: string,
  publicKeyBase64: string
): Promise<boolean> {
  if (!nativeMod || typeof nativeMod.verifyManifestSignature !== "function") return false;
  try {
    return await nativeMod.verifyManifestSignature(
      canonicalPayloadJson,
      signatureBase64,
      publicKeyBase64
    );
  } catch {
    return false;
  }
}

export async function applyDifferentialPatchNative(params: {
  patchPath: string;
  outputApkPath: string;
  expectedBaseSha256: string | null;
  expectedPatchSha256: string | null;
  expectedTargetSha256: string | null;
}): Promise<PatchApplyResult> {
  if (!nativeMod || typeof nativeMod.applyDifferentialPatch !== "function") {
    throw new Error("Differential patch engine is not available in this build.");
  }
  return nativeMod.applyDifferentialPatch(
    params.patchPath,
    params.outputApkPath,
    params.expectedBaseSha256,
    params.expectedPatchSha256,
    params.expectedTargetSha256
  );
}

export async function verifyApkFileNative(
  fileUri: string,
  expectedSha256: string | null
): Promise<ApkVerifyResult | null> {
  if (!nativeMod || typeof nativeMod.verifyApkFile !== "function") return null;
  return nativeMod.verifyApkFile(fileUri, expectedSha256);
}

export function subscribePatchProgress(
  listener: (event: PatchProgressEvent) => void
): () => void {
  if (!nativeMod) return () => {};
  try {
    const emitter = new NativeEventEmitter(
      nativeMod as unknown as ConstructorParameters<typeof NativeEventEmitter>[0]
    );
    const sub = emitter.addListener("SseUpdaterPatchProgress", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

export async function canInstallApkPackages(): Promise<boolean> {
  if (!nativeMod) return false;
  try {
    return await nativeMod.canInstallPackages();
  } catch {
    return false;
  }
}

export async function openInstallUnknownAppsSettings(): Promise<boolean> {
  if (!nativeMod) return false;
  try {
    return await nativeMod.openInstallPermissionSettings();
  } catch {
    return false;
  }
}

export async function launchNativeApkInstaller(fileUri: string): Promise<boolean> {
  if (!nativeMod) return false;
  return nativeMod.installApk(fileUri);
}
