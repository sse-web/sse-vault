import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  AppState,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import * as FileSystem from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { Ionicons } from "@expo/vector-icons";
import Markdown from "react-native-markdown-display";
import {
  checkForUpdate,
  currentVersion,
  formatBytes,
  type UpdateInfo,
} from "./updates";
import {
  applyDifferentialPatchNative,
  canInstallApkPackages,
  hasDifferentialPatchSupport,
  hasNativeApkInstaller,
  launchNativeApkInstaller,
  openInstallUnknownAppsSettings,
  subscribePatchProgress,
  verifyApkFileNative,
} from "./updater-native";
import { useOta } from "./ota";
import { Banner, Button, Card, IconButton } from "./ui";
import { c, radius } from "./theme";

const APK_CACHE_URI = `${FileSystem.cacheDirectory}sse-vault-update.apk`;
const APK_TMP_URI = `${FileSystem.cacheDirectory}sse-vault-update.apk.tmp`;
const PATCH_TMP_URI = `${FileSystem.cacheDirectory}sse-vault-update.ssediff.tmp`;
const K_AUTO_DL = "sse_auto_download_update";
/** Remembers which version/size/hash the cached verified APK on disk is. */
const K_DL_MARK = "sse_update_downloaded";

interface DownloadMark {
  version: string;
  size: number;
  sha256?: string | null;
}

async function readDownloadMark(): Promise<DownloadMark | null> {
  try {
    const raw = await SecureStore.getItemAsync(K_DL_MARK);
    return raw ? (JSON.parse(raw) as DownloadMark) : null;
  } catch {
    return null;
  }
}

async function clearDownloadMark() {
  await SecureStore.deleteItemAsync(K_DL_MARK).catch(() => {});
}

async function cleanupTempFiles() {
  await Promise.all([
    FileSystem.deleteAsync(APK_TMP_URI, { idempotent: true }).catch(() => {}),
    FileSystem.deleteAsync(PATCH_TMP_URI, { idempotent: true }).catch(() => {}),
  ]);
}

export type UpdateKind = "none" | "ota" | "patch" | "full-apk";

export type UpdateStage =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "patching"
  | "verifying"
  | "permissionNeeded"
  | "readyToInstall"
  | "installing"
  | "error";

interface UpdaterCtx {
  latest: UpdateInfo | null;
  hasUpdate: boolean;
  updateKind: UpdateKind;
  stage: UpdateStage;
  progress: number; // 0..1
  downloadedBytes: number;
  totalBytes: number;
  patchPhaseLabel: string | null;
  fallbackNotice: string | null;
  apkVerified: boolean;
  error: string | null;
  modalOpen: boolean;
  autoDownloadOnOpen: boolean;
  setAutoDownloadOnOpen: (on: boolean) => Promise<void>;
  openModal: () => void;
  minimizeToBar: () => void;
  dismissForSession: () => void;
  checkNow: (
    manual?: boolean
  ) => Promise<{
    latest: UpdateInfo | null;
    hasUpdate: boolean;
    kind: UpdateKind;
  }>;
  startUpdate: (target?: UpdateInfo, userInitiated?: boolean) => Promise<void>;
  cancelDownload: () => Promise<void>;
  retryInstall: () => Promise<void>;
  grantInstallPermission: () => Promise<void>;
  applyOtaUpdate: () => Promise<void>;
}

const Ctx = createContext<UpdaterCtx>(null as unknown as UpdaterCtx);
export const useUpdater = () => useContext(Ctx);

function headerNumber(
  headers: Record<string, string> | undefined,
  name: string
): number {
  if (!headers) return 0;
  const key = Object.keys(headers).find(
    (k) => k.toLowerCase() === name.toLowerCase()
  );
  const n = key ? Number(headers[key]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function patchPhaseText(phase: string): string {
  switch (phase) {
    case "verifying_patch":
      return "Verifying patch checksum…";
    case "verifying_base":
      return "Verifying installed APK…";
    case "patching":
      return "Applying differential patch…";
    case "verifying_target":
      return "Verifying reconstructed APK SHA-256…";
    case "verifying_apk":
      return "Verifying package ID & signing certificate…";
    case "verified":
      return "Update verified";
    default:
      return "Preparing update…";
  }
}

export function openUpdate(u: UpdateInfo) {
  Linking.openURL(u.apkUrl || u.pageUrl).catch(() => {});
}

export function UpdaterProvider({ children }: { children: React.ReactNode }) {
  const ota = useOta();

  const [latest, setLatest] = useState<UpdateInfo | null>(null);
  const [hasUpdate, setHasUpdate] = useState(false);
  const [updateKind, setUpdateKind] = useState<UpdateKind>("none");
  const [stage, setStage] = useState<UpdateStage>("idle");
  const [progress, setProgress] = useState(0);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [patchPhaseLabel, setPatchPhaseLabel] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [apkVerified, setApkVerified] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [autoDownloadOnOpen, setAutoDownloadState] = useState(true);

  const downloadRef = useRef<FileSystem.DownloadResumable | null>(null);
  const downloadedFileRef = useRef<string | null>(null);
  const waitingForPermRef = useRef(false);
  const didAutoCheckRef = useRef(false);

  const triggerInstall = useCallback(async (fileUri: string) => {
    downloadedFileRef.current = fileUri;
    if (!hasNativeApkInstaller()) {
      setStage("readyToInstall");
      return;
    }

    const allowed = await canInstallApkPackages();
    if (!allowed) {
      waitingForPermRef.current = true;
      setStage("permissionNeeded");
      setModalOpen(true);
      return;
    }

    waitingForPermRef.current = false;
    setStage("installing");
    try {
      await launchNativeApkInstaller(fileUri);
      setStage("readyToInstall");
    } catch (e) {
      const msg = (e as Error).message || "Could not open Android installer.";
      if (msg.includes("Allow from this source") || msg.includes("PERMISSION")) {
        waitingForPermRef.current = true;
        setStage("permissionNeeded");
        setModalOpen(true);
      } else {
        setError(msg);
        setStage("error");
      }
    }
  }, []);

  const downloadFileWithProgress = useCallback(
    async (
      url: string,
      destUri: string,
      expectedBytes: number
    ): Promise<{ uri: string; actualSize: number }> => {
      await FileSystem.deleteAsync(destUri, { idempotent: true }).catch(() => {});
      setDownloadedBytes(0);
      setTotalBytes(expectedBytes);
      setProgress(0);

      const resumable = FileSystem.createDownloadResumable(
        url,
        destUri,
        {},
        (dp) => {
          const written = dp.totalBytesWritten || 0;
          const total =
            dp.totalBytesExpectedToWrite > 0
              ? dp.totalBytesExpectedToWrite
              : expectedBytes;
          setDownloadedBytes(written);
          if (total > 0) {
            setTotalBytes(total);
            setProgress(Math.min(1, written / total));
          }
        }
      );
      downloadRef.current = resumable;

      const res = await resumable.downloadAsync();
      downloadRef.current = null;

      if (!res || res.status < 200 || res.status >= 300 || !res.uri) {
        await FileSystem.deleteAsync(destUri, { idempotent: true }).catch(() => {});
        throw new Error(
          `Update download failed (HTTP ${res?.status ?? "network"}).`
        );
      }

      const expected =
        headerNumber(res.headers as Record<string, string>, "content-length") ||
        expectedBytes;
      const fi = await FileSystem.getInfoAsync(res.uri);
      const actualSize = fi.exists && "size" in fi ? fi.size : 0;
      if (actualSize <= 0 || (expected > 0 && actualSize !== expected)) {
        await FileSystem.deleteAsync(res.uri, { idempotent: true }).catch(() => {});
        throw new Error(
          "The downloaded update is incomplete. Check your connection and try again."
        );
      }
      return { uri: res.uri, actualSize };
    },
    []
  );

  const downloadAndVerifyFullApk = useCallback(
    async (info: UpdateInfo, userInitiated: boolean) => {
      if (!info.apkUrl) {
        openUpdate(info);
        return;
      }

      setUpdateKind("full-apk");
      setStage("downloading");
      setPatchPhaseLabel(null);
      setApkVerified(false);

      const { uri, actualSize } = await downloadFileWithProgress(
        info.apkUrl,
        APK_TMP_URI,
        info.sizeBytes || 0
      );

      setStage("verifying");
      setPatchPhaseLabel("Verifying APK integrity & signing certificate…");
      const verifyRes = await verifyApkFileNative(uri, info.apkSha256);
      if (verifyRes && !verifyRes.valid) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        throw new Error(
          verifyRes.reason || "Downloaded APK failed security verification."
        );
      }

      await FileSystem.deleteAsync(APK_CACHE_URI, { idempotent: true }).catch(() => {});
      await FileSystem.moveAsync({ from: uri, to: APK_CACHE_URI });
      await SecureStore.setItemAsync(
        K_DL_MARK,
        JSON.stringify({
          version: info.version,
          size: actualSize,
          sha256: verifyRes?.sha256 || info.apkSha256 || null,
        })
      ).catch(() => {});

      setApkVerified(true);
      setPatchPhaseLabel("Update verified");
      setProgress(1);

      if (userInitiated) {
        await triggerInstall(APK_CACHE_URI);
      } else {
        downloadedFileRef.current = APK_CACHE_URI;
        setStage("readyToInstall");
      }
    },
    [downloadFileWithProgress, triggerInstall]
  );

  const startUpdate = useCallback(
    async (target?: UpdateInfo, userInitiated = true) => {
      // Dynamic OTA path: if an OTA update is ready, reload to apply it immediately.
      if (!target && ota.stage === "ready") {
        await ota.apply();
        return;
      }

      const info = target || latest;
      if (!info) return;
      if (!info.apkUrl && !info.patch?.patchUrl) {
        openUpdate(info);
        return;
      }
      if (!hasNativeApkInstaller()) {
        openUpdate(info);
        return;
      }

      // Reuse an already verified cached APK for this exact version & hash
      try {
        const mark = await readDownloadMark();
        if (
          mark &&
          mark.version === info.version &&
          (!info.sizeBytes || mark.size === info.sizeBytes) &&
          (!info.apkSha256 || !mark.sha256 || mark.sha256 === info.apkSha256)
        ) {
          const fi = await FileSystem.getInfoAsync(APK_CACHE_URI);
          if (fi.exists && "size" in fi && fi.size === mark.size) {
            setLatest(info);
            setHasUpdate(true);
            setError(null);
            setApkVerified(true);
            setProgress(1);
            downloadedFileRef.current = APK_CACHE_URI;
            if (userInitiated) await triggerInstall(APK_CACHE_URI);
            else setStage("readyToInstall");
            return;
          }
        }
      } catch {
        /* fall through to fresh download */
      }

      if (downloadRef.current) {
        await downloadRef.current.cancelAsync().catch(() => {});
        downloadRef.current = null;
      }

      setLatest(info);
      setHasUpdate(true);
      setError(null);
      setFallbackNotice(info.fallbackReason || null);
      setApkVerified(false);

      // Try differential patch first when compatible & supported
      const canUsePatch =
        info.mode === "patch" &&
        Boolean(info.patch?.patchUrl) &&
        hasDifferentialPatchSupport();

      if (canUsePatch && info.patch) {
        const patch = info.patch;
        setUpdateKind("patch");
        setStage("downloading");
        setPatchPhaseLabel(null);

        let unsub: (() => void) | null = null;
        try {
          const { uri: patchUri } = await downloadFileWithProgress(
            patch.patchUrl,
            PATCH_TMP_URI,
            patch.patchSizeBytes
          );

          setStage("patching");
          setProgress(0);
          setPatchPhaseLabel("Verifying patch checksum…");

          unsub = subscribePatchProgress((evt) => {
            setPatchPhaseLabel(patchPhaseText(evt.phase));
            if (
              evt.phase === "verifying_target" ||
              evt.phase === "verifying_apk" ||
              evt.phase === "verified"
            ) {
              setStage("verifying");
            }
            if (typeof evt.progress === "number" && Number.isFinite(evt.progress)) {
              setProgress(Math.max(0, Math.min(1, evt.progress)));
            }
          });

          const applied = await applyDifferentialPatchNative({
            patchPath: patchUri,
            outputApkPath: APK_CACHE_URI,
            expectedBaseSha256: patch.baseApkSha256,
            expectedPatchSha256: patch.patchSha256,
            expectedTargetSha256: patch.targetApkSha256,
          });

          unsub();
          unsub = null;
          await FileSystem.deleteAsync(patchUri, { idempotent: true }).catch(() => {});

          await SecureStore.setItemAsync(
            K_DL_MARK,
            JSON.stringify({
              version: info.version,
              size: applied.sizeBytes,
              sha256: applied.targetSha256,
            })
          ).catch(() => {});

          setApkVerified(true);
          setPatchPhaseLabel("Reconstructed APK verified");
          setProgress(1);

          if (userInitiated) {
            await triggerInstall(APK_CACHE_URI);
          } else {
            downloadedFileRef.current = APK_CACHE_URI;
            setStage("readyToInstall");
          }
          return;
        } catch (patchErr) {
          if (unsub) unsub();
          await cleanupTempFiles();
          const msg = (patchErr as Error).message || "Differential patch failed.";
          if (msg.toLowerCase().includes("cancel")) {
            setStage("available");
            return;
          }
          // Automatic safe fallback to full signed APK download
          if (info.apkUrl) {
            setFallbackNotice(
              `Differential patch failed (${msg}). Automatically falling back to the full signed APK.`
            );
            try {
              await downloadAndVerifyFullApk(info, userInitiated);
              return;
            } catch (fullErr) {
              downloadRef.current = null;
              await cleanupTempFiles();
              const fullMsg = (fullErr as Error).message || "Download failed.";
              if (fullMsg.toLowerCase().includes("cancel")) {
                setStage("available");
                return;
              }
              setError(fullMsg);
              setStage("error");
              return;
            }
          }
          setError(msg);
          setStage("error");
          return;
        }
      }

      // Direct full signed APK download
      try {
        await downloadAndVerifyFullApk(info, userInitiated);
      } catch (e) {
        downloadRef.current = null;
        await cleanupTempFiles();
        const msg = (e as Error).message || "Download failed.";
        if (msg.toLowerCase().includes("cancel")) {
          setStage("available");
          return;
        }
        setError(msg);
        setStage("error");
      }
    },
    [
      latest,
      ota,
      downloadFileWithProgress,
      downloadAndVerifyFullApk,
      triggerInstall,
    ]
  );

  const checkNow = useCallback(
    async (manual = false) => {
      if (
        stage === "downloading" ||
        stage === "patching" ||
        stage === "verifying" ||
        stage === "installing"
      ) {
        return { latest, hasUpdate, kind: updateKind };
      }
      if (manual) {
        setStage("checking");
        setError(null);
      }

      // 1. Dynamic unified check: check OTA first (keeps OTA engine internally separate).
      if (ota.stage === "ready") {
        setHasUpdate(true);
        setUpdateKind("ota");
        setStage("readyToInstall");
        if (manual) setModalOpen(true);
        return { latest: null, hasUpdate: true, kind: "ota" as UpdateKind };
      }

      if (ota.stage !== "off") {
        const otaRes = await ota.check(manual);
        if (otaRes === "ready") {
          setHasUpdate(true);
          setUpdateKind("ota");
          setStage("readyToInstall");
          if (manual) setModalOpen(true);
          return { latest: null, hasUpdate: true, kind: "ota" as UpdateKind };
        }
      }

      // 2. No OTA update — check for native differential / full APK update.
      const res = await checkForUpdate();
      setLatest(res.latest);
      setHasUpdate(res.hasUpdate);
      if (res.error) setError(res.error);

      if (res.hasUpdate && res.latest) {
        const nextKind: UpdateKind =
          res.latest.mode === "patch" && res.latest.patch ? "patch" : "full-apk";
        setUpdateKind(nextKind);
        setFallbackNotice(res.latest.fallbackReason || null);
        setStage("available");
        if (
          manual ||
          res.latest.mandatory ||
          dismissedVersion !== res.latest.version
        ) {
          setModalOpen(true);
        }
        if (
          !manual &&
          autoDownloadOnOpen &&
          (res.latest.patch?.patchUrl || res.latest.apkUrl) &&
          hasNativeApkInstaller()
        ) {
          void startUpdate(res.latest, false);
        }
        return { latest: res.latest, hasUpdate: true, kind: nextKind };
      }

      setUpdateKind("none");
      setStage(res.error ? "error" : "idle");
      void FileSystem.deleteAsync(APK_CACHE_URI, { idempotent: true }).catch(() => {});
      void cleanupTempFiles();
      void clearDownloadMark();
      return { latest: res.latest, hasUpdate: false, kind: "none" as UpdateKind };
    },
    [
      stage,
      latest,
      hasUpdate,
      updateKind,
      ota,
      dismissedVersion,
      autoDownloadOnOpen,
      startUpdate,
    ]
  );

  // Sync unified state if background OTA check finishes with a ready bundle
  useEffect(() => {
    if (
      ota.stage === "ready" &&
      stage !== "downloading" &&
      stage !== "patching" &&
      stage !== "verifying" &&
      stage !== "installing"
    ) {
      setHasUpdate(true);
      setUpdateKind("ota");
      setStage("readyToInstall");
    }
  }, [ota.stage, stage]);

  // Load saved auto-download preference & run automatic check on app launch
  useEffect(() => {
    let alive = true;
    (async () => {
      const savedPref = await SecureStore.getItemAsync(K_AUTO_DL).catch(() => null);
      const autoOn = savedPref !== "0";
      if (!alive) return;
      setAutoDownloadState(autoOn);

      if (didAutoCheckRef.current) return;
      didAutoCheckRef.current = true;

      const res = await checkForUpdate();
      if (!alive) return;
      setLatest(res.latest);
      setHasUpdate(res.hasUpdate);
      if (res.hasUpdate && res.latest) {
        const nextKind: UpdateKind =
          res.latest.mode === "patch" && res.latest.patch ? "patch" : "full-apk";
        setUpdateKind(nextKind);
        setFallbackNotice(res.latest.fallbackReason || null);
        setStage("available");
        setModalOpen(true);
        if (
          autoOn &&
          (res.latest.patch?.patchUrl || res.latest.apkUrl) &&
          hasNativeApkInstaller()
        ) {
          void startUpdate(res.latest, false);
        }
      } else {
        void FileSystem.deleteAsync(APK_CACHE_URI, { idempotent: true }).catch(() => {});
        void cleanupTempFiles();
        void clearDownloadMark();
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-resume APK install when returning from Android "Allow from this source" screen
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (
        nextState === "active" &&
        waitingForPermRef.current &&
        downloadedFileRef.current
      ) {
        void canInstallApkPackages().then((ok) => {
          if (ok && downloadedFileRef.current) {
            void triggerInstall(downloadedFileRef.current);
          }
        });
      }
    });
    return () => sub.remove();
  }, [triggerInstall]);

  const setAutoDownloadOnOpen = async (on: boolean) => {
    setAutoDownloadState(on);
    await SecureStore.setItemAsync(K_AUTO_DL, on ? "1" : "0").catch(() => {});
  };

  const cancelDownload = async () => {
    if (downloadRef.current) {
      await downloadRef.current.cancelAsync().catch(() => {});
      downloadRef.current = null;
    }
    await cleanupTempFiles();
    setStage(hasUpdate ? "available" : "idle");
    setProgress(0);
    setDownloadedBytes(0);
    setPatchPhaseLabel(null);
  };

  const retryInstall = async () => {
    if (updateKind === "ota" || ota.stage === "ready") {
      await ota.apply();
      return;
    }
    if (downloadedFileRef.current) {
      await triggerInstall(downloadedFileRef.current);
    } else if (latest) {
      await startUpdate(latest);
    }
  };

  const grantInstallPermission = async () => {
    waitingForPermRef.current = true;
    await openInstallUnknownAppsSettings();
  };

  const dismissForSession = () => {
    if (latest?.mandatory) return;
    setModalOpen(false);
    if (latest) setDismissedVersion(latest.version);
  };

  return (
    <Ctx.Provider
      value={{
        latest,
        hasUpdate,
        updateKind,
        stage,
        progress,
        downloadedBytes,
        totalBytes,
        patchPhaseLabel,
        fallbackNotice,
        apkVerified,
        error,
        modalOpen,
        autoDownloadOnOpen,
        setAutoDownloadOnOpen,
        openModal: () => setModalOpen(true),
        minimizeToBar: () => setModalOpen(false),
        dismissForSession,
        checkNow,
        startUpdate,
        cancelDownload,
        retryInstall,
        grantInstallPermission,
        applyOtaUpdate: ota.apply,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

/**
 * Unified persistent top bar for both instant (OTA) and native (differential/full APK) updates.
 */
export function UpdateRunningBar() {
  const ota = useOta();
  const {
    latest,
    updateKind,
    stage,
    progress,
    downloadedBytes,
    totalBytes,
    patchPhaseLabel,
    openModal,
    retryInstall,
    grantInstallPermission,
    applyOtaUpdate,
  } = useUpdater();

  // Unified OTA bar when an OTA update is downloading or ready (and no native update is active)
  const nativeActive =
    latest &&
    (stage === "downloading" ||
      stage === "patching" ||
      stage === "verifying" ||
      stage === "permissionNeeded" ||
      stage === "readyToInstall" ||
      stage === "installing" ||
      stage === "error");

  if (!nativeActive && (ota.stage === "ready" || ota.stage === "downloading")) {
    const isOtaReady = ota.stage === "ready";
    return (
      <Pressable
        onPress={isOtaReady ? () => void applyOtaUpdate() : undefined}
        style={{
          backgroundColor: c.card,
          borderBottomWidth: 1,
          borderBottomColor: c.accentBorder,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 9,
          }}
        >
          {isOtaReady ? (
            <Ionicons name="sparkles" size={18} color={c.ok} />
          ) : (
            <ActivityIndicator size="small" color={c.accent} />
          )}
          <Text
            numberOfLines={1}
            style={{ color: c.text, fontSize: 12, fontWeight: "700", flex: 1 }}
          >
            {isOtaReady
              ? "Update downloaded · Tap to restart and apply"
              : "Downloading instant update…"}
          </Text>
          {isOtaReady ? (
            <View
              style={{
                backgroundColor: c.accentSoft,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 999,
              }}
            >
              <Text style={{ color: c.accentLabel, fontSize: 11, fontWeight: "900" }}>
                Restart
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  }

  if (!nativeActive || !latest) return null;

  const pct = Math.round(progress * 100);
  const kindLabel = updateKind === "patch" ? "patch" : "APK";
  const label =
    stage === "downloading"
      ? `Downloading v${latest.version} ${kindLabel} · ${pct}%${totalBytes > 0 ? ` (${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)})` : ""}`
      : stage === "patching"
        ? `${patchPhaseLabel || "Applying differential patch…"} · ${pct}%`
        : stage === "verifying"
          ? patchPhaseLabel || `Verifying v${latest.version}…`
          : stage === "permissionNeeded"
            ? `Update v${latest.version} verified · Tap to allow install`
            : stage === "readyToInstall"
              ? `Update v${latest.version} ready · Tap to install`
              : stage === "installing"
                ? `Opening Android installer for v${latest.version}…`
                : `Update v${latest.version} failed · Tap for details`;

  const actionText =
    stage === "downloading" || stage === "patching" || stage === "verifying"
      ? "View"
      : stage === "permissionNeeded"
        ? "Allow"
        : stage === "readyToInstall"
          ? "Install"
          : stage === "error"
            ? "Retry"
            : "";

  const handlePress = () => {
    if (stage === "permissionNeeded") {
      void grantInstallPermission();
    } else if (stage === "readyToInstall") {
      void retryInstall();
    } else {
      openModal();
    }
  };

  const isBusy =
    stage === "downloading" ||
    stage === "patching" ||
    stage === "verifying" ||
    stage === "installing";

  return (
    <Pressable
      onPress={handlePress}
      style={{
        backgroundColor: c.card,
        borderBottomWidth: 1,
        borderBottomColor: stage === "error" ? c.danger + "66" : c.accentBorder,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 9,
        }}
      >
        {isBusy ? (
          <ActivityIndicator size="small" color={c.accent} />
        ) : (
          <Ionicons
            name={
              stage === "error"
                ? "alert-circle"
                : stage === "permissionNeeded"
                  ? "shield-checkmark-outline"
                  : "cloud-done-outline"
            }
            size={18}
            color={stage === "error" ? c.danger : c.ok}
          />
        )}
        <Text
          numberOfLines={1}
          style={{ color: c.text, fontSize: 12, fontWeight: "700", flex: 1 }}
        >
          {label}
        </Text>
        {actionText ? (
          <View
            style={{
              backgroundColor:
                stage === "error" ? c.danger + "22" : c.accentSoft,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 999,
            }}
          >
            <Text
              style={{
                color: stage === "error" ? c.danger : c.accentLabel,
                fontSize: 11,
                fontWeight: "900",
              }}
            >
              {actionText}
            </Text>
          </View>
        ) : null}
      </View>

      <View
        style={{
          height: 4,
          width: "100%",
          backgroundColor: c.card2,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            height: "100%",
            width: `${stage === "downloading" || stage === "patching" ? Math.max(4, pct) : 100}%`,
            backgroundColor:
              stage === "error"
                ? c.danger
                : stage === "readyToInstall" || stage === "installing"
                  ? c.ok
                  : c.accent,
          }}
        />
      </View>
    </Pressable>
  );
}

/**
 * Unified Update Modal for instant (OTA), differential patch, and full signed APK updates.
 */
export function UpdateModal() {
  const ota = useOta();
  const {
    latest,
    updateKind,
    stage,
    progress,
    downloadedBytes,
    totalBytes,
    patchPhaseLabel,
    fallbackNotice,
    apkVerified,
    error,
    modalOpen,
    minimizeToBar,
    dismissForSession,
    startUpdate,
    cancelDownload,
    retryInstall,
    grantInstallPermission,
    applyOtaUpdate,
  } = useUpdater();

  if (!modalOpen) return null;

  // OTA-ready modal state
  if (updateKind === "ota" && ota.stage === "ready" && !latest) {
    return (
      <Modal
        visible={modalOpen}
        transparent
        animationType="fade"
        onRequestClose={dismissForSession}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: "rgba(0,0,0,0.74)",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <Card style={{ gap: 14 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1 }}>
                <View
                  style={{
                    width: 42,
                    height: 42,
                    borderRadius: radius.md,
                    backgroundColor: c.accentSoft,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Ionicons name="sparkles" size={22} color={c.accentLabel} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: c.text, fontSize: 17, fontWeight: "900" }}>
                    Update Ready
                  </Text>
                  <Text style={{ color: c.muted, fontSize: 11, marginTop: 2 }}>
                    Instant update downloaded · restart to apply
                  </Text>
                </View>
              </View>
              <IconButton icon="close" onPress={dismissForSession} label="Close" />
            </View>
            <Button
              title="Restart & Apply Now"
              icon="refresh"
              onPress={() => void applyOtaUpdate()}
            />
            <Button
              title="Later"
              variant="ghost"
              onPress={dismissForSession}
              style={{ height: 42 }}
            />
          </Card>
        </View>
      </Modal>
    );
  }

  if (!latest) return null;

  const pct = Math.round(progress * 100);
  const isWorking =
    stage === "downloading" || stage === "patching" || stage === "verifying";
  const hasPatch = Boolean(latest.patch && updateKind === "patch");

  return (
    <Modal
      visible={modalOpen}
      transparent
      animationType="fade"
      onRequestClose={
        latest.mandatory
          ? undefined
          : isWorking
            ? minimizeToBar
            : dismissForSession
      }
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.74)",
          justifyContent: "center",
          padding: 20,
        }}
      >
        <Card style={{ gap: 14, maxHeight: "86%" }}>
          {/* Header */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                flex: 1,
              }}
            >
              <View
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: radius.md,
                  backgroundColor: c.accentSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Ionicons
                  name={hasPatch ? "flash-outline" : "cloud-download-outline"}
                  size={22}
                  color={c.accentLabel}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text
                  style={{ color: c.text, fontSize: 17, fontWeight: "900" }}
                >
                  {stage === "downloading"
                    ? hasPatch
                      ? "Downloading Smart Patch…"
                      : "Downloading Update…"
                    : stage === "patching"
                      ? "Applying Differential Patch…"
                      : stage === "verifying"
                        ? "Verifying Security…"
                        : stage === "readyToInstall"
                          ? "Update Ready to Install"
                          : stage === "permissionNeeded"
                            ? "One-Time Install Permission"
                            : latest.mandatory
                              ? `Required Update · v${latest.version}`
                              : `Update Available · v${latest.version}`}
                </Text>
                <Text
                  style={{
                    color: c.muted,
                    fontSize: 11,
                    fontFamily: "monospace",
                    marginTop: 2,
                  }}
                >
                  v{currentVersion()} → v{latest.version}
                  {latest.manifestVerified ? " · Signed" : ""}
                </Text>
              </View>
            </View>
            {!latest.mandatory ? (
              <IconButton
                icon="close"
                onPress={isWorking ? minimizeToBar : dismissForSession}
                label="Close"
              />
            ) : null}
          </View>

          {/* Download Size & Differential Savings Breakdown */}
          {(latest.sizeBytes || latest.patch) && (
            <View
              style={{
                backgroundColor: c.card2,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: radius.md,
                padding: 11,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>
                  Full APK size
                </Text>
                <Text style={{ color: c.text, fontSize: 12, fontFamily: "monospace", fontWeight: "700" }}>
                  {formatBytes(latest.patch?.fullApkSizeBytes || latest.sizeBytes) || "—"}
                </Text>
              </View>
              {latest.patch ? (
                <>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                    <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>
                      Differential patch
                    </Text>
                    <Text style={{ color: c.accentLabel, fontSize: 12, fontFamily: "monospace", fontWeight: "900" }}>
                      {formatBytes(latest.patch.patchSizeBytes)}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                    <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>
                      Estimated savings
                    </Text>
                    <Text style={{ color: c.ok, fontSize: 12, fontFamily: "monospace", fontWeight: "900" }}>
                      {latest.patch.savingsPercent.toFixed(1)}% ({formatBytes(latest.patch.savingsBytes)} saved)
                    </Text>
                  </View>
                </>
              ) : null}
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>
                  Verification
                </Text>
                <Text
                  style={{
                    color: apkVerified || latest.manifestVerified ? c.ok : c.muted,
                    fontSize: 11,
                    fontWeight: "700",
                  }}
                >
                  {apkVerified
                    ? "SHA-256 & signing certificate verified"
                    : latest.manifestVerified
                      ? "Manifest signature verified"
                      : "SHA-256 checked on download"}
                </Text>
              </View>
            </View>
          )}

          {/* Fallback Notice */}
          {fallbackNotice ? (
            <View
              style={{
                backgroundColor: c.accentSoft,
                borderWidth: 1,
                borderColor: c.accentBorder,
                borderRadius: radius.md,
                padding: 10,
              }}
            >
              <Text style={{ color: c.text, fontSize: 11, lineHeight: 16 }}>
                {fallbackNotice}
              </Text>
            </View>
          ) : null}

          {/* Live Progress Bar */}
          {(isWorking || stage === "readyToInstall" || stage === "installing") && (
            <View
              style={{
                backgroundColor: c.card2,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: radius.lg,
                padding: 14,
                gap: 8,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{ color: c.text, fontSize: 12, fontWeight: "800", flex: 1 }}
                >
                  {stage === "downloading"
                    ? hasPatch
                      ? "Downloading differential patch…"
                      : "Downloading signed APK…"
                    : stage === "patching" || stage === "verifying"
                      ? patchPhaseLabel || "Applying & verifying update…"
                      : stage === "installing"
                        ? "Launching Android installer…"
                        : "Verified & ready to install"}
                </Text>
                <Text
                  style={{
                    color: isWorking ? c.accentLabel : c.ok,
                    fontSize: 13,
                    fontWeight: "900",
                    fontFamily: "monospace",
                  }}
                >
                  {stage === "downloading" || stage === "patching" ? `${pct}%` : "100%"}
                </Text>
              </View>

              <View
                style={{
                  height: 10,
                  borderRadius: 5,
                  backgroundColor: c.borderStrong,
                  overflow: "hidden",
                }}
              >
                <View
                  style={{
                    height: "100%",
                    borderRadius: 5,
                    width: `${stage === "downloading" || stage === "patching" ? Math.max(4, pct) : 100}%`,
                    backgroundColor: isWorking ? c.accent : c.ok,
                  }}
                />
              </View>

              <Text
                style={{
                  color: c.muted,
                  fontSize: 11,
                  fontFamily: "monospace",
                }}
              >
                {stage === "downloading"
                  ? totalBytes > 0
                    ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}`
                    : downloadedBytes > 0
                      ? `${formatBytes(downloadedBytes)} downloaded`
                      : "Connecting to SSE Vault release server…"
                  : patchPhaseLabel || "Complete"}
              </Text>
            </View>
          )}

          {/* One-Time Android Permission Helper */}
          {stage === "permissionNeeded" && (
            <View
              style={{
                backgroundColor: c.accentSoft,
                borderWidth: 1,
                borderColor: c.accentBorder,
                borderRadius: radius.lg,
                padding: 13,
                gap: 6,
              }}
            >
              <Text
                style={{
                  color: c.accentLabel,
                  fontSize: 12,
                  fontWeight: "800",
                }}
              >
                Allow SSE Vault to install updates
              </Text>
              <Text style={{ color: c.text, fontSize: 12, lineHeight: 18 }}>
                Tap below, turn on &ldquo;Allow from this source&rdquo; once, and
                SSE Vault will automatically finish updating as soon as you come
                back.
              </Text>
            </View>
          )}

          {/* Error & Recovery Instructions */}
          {error ? (
            <View
              style={{
                backgroundColor: c.danger + "1a",
                borderWidth: 1,
                borderColor: c.danger + "55",
                borderRadius: radius.md,
                padding: 11,
                gap: 4,
              }}
            >
              <Text style={{ color: c.danger, fontSize: 12, fontWeight: "700" }}>
                {error}
              </Text>
              <Text style={{ color: c.muted, fontSize: 11, lineHeight: 16 }}>
                If installation fails repeatedly, tap &ldquo;Open in Browser&rdquo; to
                download the signed APK directly. Your encrypted vault data stays on
                your SSE account.
              </Text>
            </View>
          ) : null}

          {/* Changelog Notes */}
          {latest.notes && !isWorking ? (
            <ScrollView
              style={{
                maxHeight: 140,
                backgroundColor: c.card2,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: radius.md,
                padding: 11,
              }}
            >
              <Text
                style={{
                  color: c.muted,
                  fontSize: 11,
                  fontWeight: "800",
                  marginBottom: 4,
                }}
              >
                WHAT&apos;S NEW
              </Text>
              <Markdown
                style={{
                  body: { color: c.text, fontSize: 12, lineHeight: 18 },
                  heading1: { color: c.text, fontSize: 17, fontWeight: "900" },
                  heading2: { color: c.text, fontSize: 15, fontWeight: "800", marginTop: 8 },
                  heading3: { color: c.text, fontSize: 13, fontWeight: "800" },
                  paragraph: { marginTop: 3, marginBottom: 7 },
                  bullet_list: { marginVertical: 3 },
                  ordered_list: { marginVertical: 3 },
                  list_item: { marginVertical: 2 },
                  strong: { color: c.text, fontWeight: "900" },
                  em: { color: c.text },
                  code_inline: { color: c.accentLabel, backgroundColor: c.card, borderRadius: 4 },
                  fence: { color: c.text, backgroundColor: c.card, borderRadius: 7, padding: 8 },
                  blockquote: { borderLeftColor: c.accent, borderLeftWidth: 3, paddingLeft: 8, marginLeft: 2 },
                  link: { color: c.accentLabel, textDecorationLine: "underline" },
                  hr: { backgroundColor: c.border },
                }}
              >
                {latest.notes}
              </Markdown>
            </ScrollView>
          ) : null}

          {/* Action Buttons */}
          {isWorking ? (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title="Hide to Bar"
                variant="ghost"
                onPress={minimizeToBar}
                style={{ flex: 1, height: 44 }}
              />
              {stage === "downloading" ? (
                <Button
                  title="Cancel"
                  variant="danger"
                  onPress={() => void cancelDownload()}
                  style={{ flex: 1, height: 44 }}
                />
              ) : null}
            </View>
          ) : stage === "permissionNeeded" ? (
            <View style={{ gap: 8 }}>
              <Button
                title="Allow & Continue Install"
                icon="shield-checkmark-outline"
                onPress={() => void grantInstallPermission()}
              />
              {!latest.mandatory ? (
                <Button
                  title="Later"
                  variant="ghost"
                  onPress={minimizeToBar}
                  style={{ height: 42 }}
                />
              ) : null}
            </View>
          ) : stage === "readyToInstall" ? (
            <View style={{ gap: 8 }}>
              <Button
                title={`Install v${latest.version} Now`}
                icon="checkmark-circle-outline"
                onPress={() => void retryInstall()}
              />
              {!latest.mandatory ? (
                <Button
                  title="Install Later"
                  variant="ghost"
                  onPress={minimizeToBar}
                  style={{ height: 42 }}
                />
              ) : null}
            </View>
          ) : (
            <View style={{ gap: 8 }}>
              <Button
                title={
                  stage === "error"
                    ? "Retry Update"
                    : hasPatch && latest.patch
                      ? `Update to v${latest.version} (${formatBytes(latest.patch.patchSizeBytes)})`
                      : `Update to v${latest.version}`
                }
                icon={hasPatch ? "flash-outline" : "cloud-download-outline"}
                onPress={() => void startUpdate(latest)}
              />
              <View style={{ flexDirection: "row", gap: 8 }}>
                {!latest.mandatory ? (
                  <Button
                    title="Later"
                    variant="ghost"
                    onPress={dismissForSession}
                    style={{ flex: 1, height: 42 }}
                  />
                ) : null}
                {stage === "error" && (
                  <Button
                    title="Open in Browser"
                    variant="ghost"
                    onPress={() => openUpdate(latest)}
                    style={{ flex: 1, height: 42 }}
                  />
                )}
              </View>
            </View>
          )}
        </Card>
      </View>
    </Modal>
  );
}

/**
 * Compact Home screen card when an update is available but the user tapped "Later"
 * or hasn't started downloading yet.
 */
export function UpdateNotice() {
  const { latest, hasUpdate, updateKind, stage, startUpdate, openModal } =
    useUpdater();
  const [hidden, setHidden] = useState<string | null>(null);

  if (
    !hasUpdate ||
    !latest ||
    updateKind === "ota" ||
    hidden === latest.version ||
    stage === "downloading" ||
    stage === "patching" ||
    stage === "verifying" ||
    stage === "readyToInstall" ||
    stage === "permissionNeeded"
  ) {
    return null;
  }

  const body = latest.patch
    ? `Smart update (${formatBytes(latest.patch.patchSizeBytes)}, saves ${latest.patch.savingsPercent.toFixed(0)}%) ready to download.`
    : "Tap below to download and install the signed update right inside SSE Vault.";

  return (
    <Banner
      icon={latest.patch ? "flash-outline" : "cloud-download-outline"}
      title={`Update available · v${latest.version}`}
      body={body}
      action="Update now"
      onAction={() => {
        openModal();
        void startUpdate(latest);
      }}
      onClose={latest.mandatory ? undefined : () => setHidden(latest.version)}
    />
  );
}
