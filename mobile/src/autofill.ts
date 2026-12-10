import { NativeModules, Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";
import type { VaultItem } from "./types";

interface SseAutofillNative {
  isSupported(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  openSettings(): Promise<boolean>;
  getPrefs(): Promise<{ syncEnabled: boolean; requireAuth: boolean; count: number }>;
  setPrefs(syncEnabled: boolean, requireAuth: boolean): Promise<boolean>;
  syncEntries(entriesJson: string): Promise<number>;
  clearEntries(): Promise<boolean>;
  getPendingSaves(): Promise<string>;
  clearPendingSaves(): Promise<boolean>;
}

interface SseAutofillIosNative {
  isSupported(): Promise<boolean>;
  getStatus(): Promise<{ enabled: boolean; syncEnabled: boolean; count: number }>;
  setSyncEnabled(on: boolean): Promise<boolean>;
  syncEntries(entriesJson: string): Promise<number>;
  clearEntries(): Promise<boolean>;
  openSettings(): Promise<boolean>;
}

export interface AutofillStatus {
  platform: "android" | "ios" | null;
  /** iOS always asks for Face ID / passcode; Android lets the user turn the prompt off. */
  canDisableAuth: boolean;
  supported: boolean;
  enabled: boolean;
  syncEnabled: boolean;
  requireAuth: boolean;
  syncedCount: number;
}

export interface PendingAutofillSave {
  webDomain: string;
  packageName: string;
  username: string;
  password: string;
  savedAt: number;
}

const nativeMod: SseAutofillNative | null =
  Platform.OS === "android" && NativeModules?.SseAutofill
    ? (NativeModules.SseAutofill as SseAutofillNative)
    : null;

/** Expo module from modules/sse-autofill-ios; null in Expo Go / before a native iOS build. */
const iosMod: SseAutofillIosNative | null =
  Platform.OS === "ios" ? requireOptionalNativeModule<SseAutofillIosNative>("SseAutofillIos") : null;

const UNSUPPORTED: AutofillStatus = {
  platform: null,
  canDisableAuth: true,
  supported: false,
  enabled: false,
  syncEnabled: false,
  requireAuth: true,
  syncedCount: 0,
};

/** The payload both platforms store. Same fields everywhere: no platform-specific vault format. */
export function buildAutofillPayload(items: VaultItem[]) {
  return items
    .filter((i) => (i.entryType || "login") === "login")
    .map((i) => ({
      id: i.id,
      domainKey: i.domainKey || "",
      appName: i.appName || "",
      label: i.label || "",
      email: i.email || "",
      username: i.username || "",
      password: i.password || "",
      authType: i.authType || "password",
      oauthProvider: i.oauthProvider || "",
    }));
}

export async function getAutofillStatus(): Promise<AutofillStatus> {
  if (iosMod) {
    try {
      const [supported, st] = await Promise.all([iosMod.isSupported(), iosMod.getStatus()]);
      return {
        platform: "ios",
        canDisableAuth: false,
        supported: Boolean(supported),
        enabled: Boolean(st?.enabled),
        syncEnabled: Boolean(st?.syncEnabled),
        requireAuth: true,
        syncedCount: Number(st?.count || 0),
      };
    } catch {
      return UNSUPPORTED;
    }
  }
  if (!nativeMod) return UNSUPPORTED;
  try {
    const [supported, enabled, prefs] = await Promise.all([
      nativeMod.isSupported(),
      nativeMod.isEnabled(),
      nativeMod.getPrefs(),
    ]);
    return {
      platform: "android",
      canDisableAuth: true,
      supported: Boolean(supported),
      enabled: Boolean(enabled),
      syncEnabled: Boolean(prefs?.syncEnabled),
      requireAuth: Boolean(prefs?.requireAuth),
      syncedCount: Number(prefs?.count || 0),
    };
  } catch {
    return UNSUPPORTED;
  }
}

/** Opens the system screen where the user picks SSE Vault as the autofill provider (best effort on iOS). */
export async function openAutofillSettings(): Promise<boolean> {
  if (iosMod) {
    try {
      return await iosMod.openSettings();
    } catch {
      return false;
    }
  }
  return openAndroidAutofillSettings();
}

export async function openAndroidAutofillSettings(): Promise<boolean> {
  if (!nativeMod) return false;
  try {
    return await nativeMod.openSettings();
  } catch {
    return false;
  }
}

export async function setAutofillPrefs(
  syncEnabled: boolean,
  requireAuth: boolean
): Promise<boolean> {
  if (iosMod) {
    try {
      return await iosMod.setSyncEnabled(syncEnabled); // iOS authentication cannot be disabled
    } catch {
      return false;
    }
  }
  if (!nativeMod) return false;
  try {
    return await nativeMod.setPrefs(syncEnabled, requireAuth);
  } catch {
    return false;
  }
}

/**
 * Syncs active Login items to the platform AutoFill store: Android KeyStore-encrypted file, or the iOS shared Keychain group.
 */
export async function syncVaultToAutofill(items: VaultItem[]): Promise<number> {
  if (!nativeMod && !iosMod) return 0;
  try {
    const json = JSON.stringify(buildAutofillPayload(items));
    return iosMod ? await iosMod.syncEntries(json) : await nativeMod!.syncEntries(json);
  } catch {
    return 0;
  }
}

export async function clearAutofillData(): Promise<void> {
  if (iosMod) {
    try {
      await iosMod.clearEntries();
    } catch {
      /* ignore */
    }
    return;
  }
  if (!nativeMod) return;
  try {
    await nativeMod.clearEntries();
    await nativeMod.clearPendingSaves();
  } catch {
    /* ignore */
  }
}

export async function loadPendingAutofillSaves(): Promise<PendingAutofillSave[]> {
  if (!nativeMod) return [];
  try {
    const raw = await nativeMod.getPendingSaves();
    const parsed: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return (parsed as PendingAutofillSave[]).filter(
      (x) => Boolean(x && (x.username || x.password))
    );
  } catch {
    return [];
  }
}

export async function clearPendingAutofillSaves(): Promise<void> {
  if (!nativeMod) return;
  try {
    await nativeMod.clearPendingSaves();
  } catch {
    /* ignore */
  }
}
