import React, { useEffect, useState } from "react";
import {
  Alert,
  AppState,
  Linking,
  Modal,
  ScrollView,
  Switch,
  Text,
  View,
} from "react-native";
import * as FileSystem from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useAuth } from "../auth";
import { api } from "../api";
import { API_BASE } from "../config";
import { useVault } from "../vault";
import { usePrefs } from "../prefs";
import { c } from "../theme";
import { clearOffline, isOfflineEnabled, setOfflineEnabled } from "../offline";
import { getAutofillStatus, openAutofillSettings, setAutofillPrefs, syncVaultToAutofill, type AutofillStatus } from "../autofill";
import { currentVersion } from "../updates";
import { WhatsNewModal } from "../WhatsNew";
import { LATEST_VERSION } from "../changelog.generated";
import { useUpdater } from "../Update";
import { useOta } from "../ota";
import * as Application from "expo-application";
import { ThemeCustomizerCard } from "../ThemeCustomizerCard";
import {
  Button,
  Card,
  Chip,
  Field,
  IconButton,
  SectionTitle,
  SettingsRow,
  Toast,
  useToast,
} from "../ui";
import type { ActivityEvent } from "../types";
import { DEFAULT_SECURITY_QUESTIONS } from "../lib/domain";
import { PinPad } from "./Pin";

const AUTO_LOCK: { m: number; label: string }[] = [
  { m: 1, label: "1 min" },
  { m: 5, label: "5 min" },
  { m: 15, label: "15 min" },
  { m: 30, label: "30 min" },
  { m: 60, label: "1 hour" },
  { m: 0, label: "Only when closed" },
];

export default function Settings({ onImport, onTrash, onArchive, onDevices, onNotifications, onFolders, onShares, onSync }: { onImport: () => void; onTrash: () => void; onArchive: () => void; onDevices: () => void; onNotifications: () => void; onFolders: () => void; onShares: () => void; onSync: () => void }) {
  const {
    user,
    pinStatus,
    offline,
    lock,
    signOut,
    bioAvailable,
    bioEnabled,
    enableBiometrics,
    disableBiometrics,
    setAutoLock,
    setSecurityQuestions,
    setEmailAlerts,
    error,
    clearError,
    reconnect,
  } = useAuth();
  const { theme, setTheme, resetTheme, privacyBlur, setPrivacyBlur, swipe, setSwipe } =
    usePrefs();
  const { items, archivedItems, savedAt, refresh } = useVault();
  const updater = useUpdater();
  const ota = useOta();
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const toast = useToast();

  const [bioModal, setBioModal] = useState(false);
  const [pinModal, setPinModal] = useState(false);
  const [offlineOn, setOfflineOn] = useState(true);
  const [pin, setPin] = useState("");
  const [checking, setChecking] = useState(false);
  const [encModal, setEncModal] = useState(false);
  const [encPass, setEncPass] = useState("");
  const [encBusy, setEncBusy] = useState(false);
  const [autoCatBusy, setAutoCatBusy] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [sqModal, setSqModal] = useState(false);
  const [sq1, setSq1] = useState(DEFAULT_SECURITY_QUESTIONS[0]);
  const [sq2, setSq2] = useState(DEFAULT_SECURITY_QUESTIONS[1]);
  const [ans1, setAns1] = useState("");
  const [ans2, setAns2] = useState("");
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [autofill, setAutofill] = useState<AutofillStatus>({
    platform: null,
    canDisableAuth: true,
    supported: false,
    enabled: false,
    syncEnabled: false,
    requireAuth: true,
    syncedCount: 0,
  });

  const refreshAutofillStatus = async () => {
    const st = await getAutofillStatus();
    setAutofill(st);
  };

  useEffect(() => {
    if (pinStatus?.securityQuestions && pinStatus.securityQuestions.length >= 2) {
      setSq1(pinStatus.securityQuestions[0]);
      setSq2(pinStatus.securityQuestions[1]);
    }
  }, [pinStatus?.securityQuestions]);

  const handleAutoCategorize = async () => {
    if (offline || autoCatBusy) return;
    setAutoCatBusy(true);
    try {
      const res = await api.autoCategorize(true);
      await refresh();
      toast.show(
        res.updatedCount > 0
          ? `Auto-segregated ${res.updatedCount} of ${res.scannedCount} accounts`
          : `All ${res.scannedCount} accounts already categorized`
      );
    } catch (e) {
      Alert.alert("Auto-categorize failed", (e as Error).message);
    } finally {
      setAutoCatBusy(false);
    }
  };

  useEffect(() => {
    void isOfflineEnabled().then(setOfflineOn);
    void refreshAutofillStatus();
    if (!offline) {
      void api
        .activity()
        .then((list) => setActivity(Array.isArray(list) ? list : []))
        .catch(() => {});
    }
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void refreshAutofillStatus();
    });
    return () => sub.remove();
  }, [offline]);

  const doEncryptedExport = async () => {
    if (encPass.trim().length < 8) {
      Alert.alert("Short passphrase", "Passphrase must be at least 8 characters. It cannot be recovered if you forget it.");
      return;
    }
    setEncBusy(true);
    try {
      const text = await api.exportEncrypted(encPass.trim());
      const stamp = new Date().toISOString().slice(0, 10);
      const uri = `${FileSystem.cacheDirectory}sse-vault-encrypted-${stamp}.ssevault`;
      await FileSystem.writeAsStringAsync(uri, text);
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: "application/json" });
      }
      await FileSystem.deleteAsync(uri, { idempotent: true });
      setEncPass("");
      setEncModal(false);
      toast.show("Encrypted .ssevault exported!");
    } catch (e) {
      Alert.alert("Export failed", (e as Error).message);
    } finally {
      setEncBusy(false);
    }
  };

  const onBioPin = async (v: string) => {
    setPin(v);
    if (v.length === 6) {
      const ok = await enableBiometrics(v);
      setPin("");
      if (ok) setBioModal(false);
    }
  };

  const doExport = async (fmt: "json" | "csv") => {
    Alert.alert(
      `Export ${fmt.toUpperCase()}?`,
      "The file contains your passwords in plain text. Only save it somewhere you trust, and delete it when you're done.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Export",
          onPress: async () => {
            try {
              const text = await api.exportText(fmt);
              const stamp = new Date().toISOString().slice(0, 10);
              const uri = `${FileSystem.cacheDirectory}sse-vault-${fmt === "json" ? "backup" : "passwords"}-${stamp}.${fmt}`;
              await FileSystem.writeAsStringAsync(uri, text);
              if (await Sharing.isAvailableAsync()) {
                await Sharing.shareAsync(uri, {
                  mimeType: fmt === "json" ? "application/json" : "text/csv",
                });
              } else {
                Alert.alert(
                  "Sharing unavailable",
                  "This device can't open the share sheet."
                );
              }
              await FileSystem.deleteAsync(uri, { idempotent: true });
            } catch (e) {
              Alert.alert("Export failed", (e as Error).message);
            }
          },
        },
      ]
    );
  };

  const checkUpdates = async () => {
    setChecking(true);
    const r = await updater.checkNow(true);
    setChecking(false);
    if (!r.hasUpdate) {
      toast.show(r.latest ? "You're up to date" : "Couldn't check for updates");
    }
  };

  const toggleOffline = async (on: boolean) => {
    setOfflineOn(on);
    await setOfflineEnabled(on);
    toast.show(
      on
        ? "Offline copy updates the next time you unlock"
        : "Offline copy erased"
    );
  };

  const ago = savedAt ? new Date(savedAt).toLocaleString() : "—";

  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 110 }}>
        <Text
          style={{
            color: c.text,
            fontSize: 28,
            fontWeight: "900",
            marginBottom: 16,
          }}
        >
          Settings
        </Text>

        <Card>
          <Text style={{ color: c.text, fontSize: 18, fontWeight: "800" }}>
            {user?.name}
          </Text>
          <Text style={{ color: c.muted, marginTop: 2 }}>{user?.email}</Text>
          <Text style={{ color: c.faint, fontSize: 12, marginTop: 6 }}>
            SSE Accounts · {user?.sseRole}
          </Text>
        </Card>

        {/* Exact Website Theme Customizer (Light/Dark/Auto + 12 Presets + 18 Accents + 9 Surfaces + 7 Radii) */}
        <SectionTitle>Appearance</SectionTitle>
        <ThemeCustomizerCard
          theme={theme}
          onChange={setTheme}
          onReset={resetTheme}
        />

        <SectionTitle>{autofill.platform === "ios" ? "iOS AutoFill" : "Autofill"}</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="sparkles-outline"
            title={autofill.platform === "ios" ? "Passwords AutoFill" : "Android System Autofill"}
            subtitle={
              !autofill.supported
                ? autofill.platform === "ios"
                  ? "Needs the native iOS build (not available in Expo Go)"
                  : "Requires a native Android 8.0+ build"
                : autofill.enabled
                  ? `Active · ${autofill.syncedCount} login(s) ready in Safari & apps`
                  : autofill.platform === "ios"
                    ? "Settings → General → AutoFill & Passwords → turn on SSE Vault"
                    : "Tap to select SSE Vault as your Android autofill provider"
            }
            onPress={
              autofill.supported
                ? async () => {
                    await openAutofillSettings();
                  }
                : undefined
            }
          />
          {autofill.supported && (
            <>
              <SettingsRow
                icon="sync-outline"
                title="Sync logins to AutoFill"
                subtitle={
                  autofill.platform === "ios"
                    ? "Stored in the iOS Keychain on this device only (not iCloud, not backups)"
                    : "Encrypts logins with Android KeyStore for instant autofill"
                }
                right={
                  <Switch
                    value={autofill.syncEnabled}
                    trackColor={{ true: c.accent, false: c.border }}
                    thumbColor="#fff"
                    accessibilityLabel="Sync logins to AutoFill"
                    onValueChange={async (on) => {
                      await setAutofillPrefs(on, autofill.requireAuth);
                      if (on) await syncVaultToAutofill(items);
                      await refreshAutofillStatus();
                      toast.show(on ? "Logins synced to AutoFill" : "AutoFill data cleared");
                    }}
                  />
                }
                last={!autofill.canDisableAuth}
              />
              {autofill.canDisableAuth ? (
                <SettingsRow
                  icon="finger-print-outline"
                  title="Require Biometrics before filling"
                  subtitle="Prompt fingerprint / screen lock before filling passwords"
                  right={
                    <Switch
                      value={autofill.requireAuth}
                      trackColor={{ true: c.accent, false: c.border }}
                      thumbColor="#fff"
                      accessibilityLabel="Require biometrics before filling"
                      onValueChange={async (on) => {
                        await setAutofillPrefs(autofill.syncEnabled, on);
                        await refreshAutofillStatus();
                        toast.show(on ? "Biometric lock required for Autofill" : "Direct 1-tap Autofill enabled");
                      }}
                    />
                  }
                  last
                />
              ) : null}
            </>
          )}
        </Card>
        {autofill.supported && (
          <Text style={{ color: c.faint, fontSize: 11, marginTop: 6, lineHeight: 16 }}>
            {autofill.platform === "ios"
              ? "Face ID, Touch ID or your passcode is always required before a password is filled. If you haven’t opened SSE Vault for 14 days, AutoFill asks you to open it first. iOS doesn’t tell AutoFill which app is asking, so for apps you pick the login from the list."
              : "Chrome tip: Open Chrome → Settings → Autofill services → choose “Autofill using another service” for native website autofill. Choosing a login for an app once lets you remember it for that app."}
          </Text>
        )}

        <SectionTitle>Security &amp; Privacy</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="eye-off-outline"
            title="Privacy Blur Curtain"
            subtitle="Blur emails, passwords, TOTP codes and backup keys on screen"
            right={
              <Switch
                value={privacyBlur}
                trackColor={{ true: c.accent, false: c.border }}
                thumbColor="#fff"
                onValueChange={setPrivacyBlur}
              />
            }
          />
          <SettingsRow
            icon="keypad-outline"
            title="Change Vault PIN"
            subtitle={
              offline
                ? "Needs an internet connection"
                : "Update your 6-digit PIN"
            }
            onPress={offline ? undefined : () => setPinModal(true)}
          />
          <SettingsRow
            icon="help-circle-outline"
            title="Security Questions (Forgot PIN)"
            subtitle={
              pinStatus?.hasSecurityQuestions
                ? "Active · Answers are NOT case-sensitive"
                : "Set 2 recovery questions to reset a forgotten PIN"
            }
            onPress={offline ? undefined : () => setSqModal(true)}
          />
          {bioAvailable && (
            <SettingsRow
              icon="finger-print"
              title="Biometric unlock"
              subtitle="Use fingerprint or face instead of the PIN"
              right={
                <Switch
                  value={bioEnabled}
                  trackColor={{ true: c.accent, false: c.border }}
                  thumbColor="#fff"
                  onValueChange={(v) =>
                    v
                      ? (clearError(), setBioModal(true))
                      : void disableBiometrics()
                  }
                />
              }
            />
          )}
          <SettingsRow
            icon="lock-closed-outline"
            title="Lock vault now"
            onPress={lock}
            last
          />
        </Card>

        <Card style={{ marginTop: 12, opacity: offline ? 0.5 : 1 }}>
          <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>
            Auto-lock
          </Text>
          <Text
            style={{
              color: c.muted,
              fontSize: 12,
              marginTop: 2,
              marginBottom: 10,
            }}
          >
            Locks only when the app is in the background or closed, never while you are using it. Lock after being in the background for:
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {AUTO_LOCK.map((o) => (
              <Chip
                key={o.m}
                label={o.label}
                active={pinStatus?.autoLockMinutes === o.m}
                onPress={async () => {
                  if (offline) return;
                  await setAutoLock(o.m);
                  toast.show(`Auto-lock set to ${o.label}`);
                }}
              />
            ))}
          </View>
        </Card>

        <SectionTitle>Swipe actions</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="swap-horizontal-outline"
            title="Swipe to archive or delete"
            subtitle="Swipe a card right to archive, left to move to Trash. Saved on this device."
            right={
              <Switch
                value={swipe.enabled}
                trackColor={{ true: c.accent, false: c.border }}
                thumbColor="#fff"
                onValueChange={(v) => setSwipe({ enabled: v })}
              />
            }
            last={!swipe.enabled}
          />
          {swipe.enabled && (
            <>
              <SettingsRow
                icon="archive-outline"
                title="Swipe right to Archive"
                right={
                  <Switch
                    value={swipe.archive}
                    trackColor={{ true: c.accent, false: c.border }}
                    thumbColor="#fff"
                    onValueChange={(v) => setSwipe({ archive: v })}
                  />
                }
              />
              <SettingsRow
                icon="trash-outline"
                title="Swipe left to Delete"
                subtitle="Moves to the 30-day Trash. You can undo right away."
                right={
                  <Switch
                    value={swipe.delete}
                    trackColor={{ true: c.accent, false: c.border }}
                    thumbColor="#fff"
                    onValueChange={(v) => setSwipe({ delete: v })}
                  />
                }
                last
              />
            </>
          )}
        </Card>

        <SectionTitle>About</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="information-circle-outline"
            title={`SSE Vault ${LATEST_VERSION}`}
            subtitle={
              ota.stage === "off"
                ? `App build ${Application.nativeApplicationVersion ?? "?"} · instant updates off in this build`
                : `App build ${Application.nativeApplicationVersion ?? "?"} · runtime ${ota.info.runtimeVersion ?? "?"} · ${ota.info.embedded ? "built-in bundle" : "updated over the air"}`
            }
          />
          <SettingsRow
            icon="cloud-download-outline"
            title="Instant updates"
            subtitle={
              ota.stage === "off"
                ? "Not available in this build. APK updates still work."
                : ota.stage === "checking"
                  ? "Checking…"
                  : ota.stage === "downloading"
                    ? "Downloading update…"
                    : ota.stage === "ready"
                      ? "Update downloaded. Tap to restart and apply."
                      : ota.stage === "error"
                        ? ota.error || "Could not check."
                        : `Up to date · ${ota.info.embedded ? "built-in" : "OTA"} bundle`
            }
            onPress={
              ota.stage === "off"
                ? undefined
                : ota.stage === "ready"
                  ? () => void ota.apply()
                  : async () => {
                      const r = await ota.check(true);
                      toast.show(r === "none" ? "You have the latest version" : r === "ready" ? "Update ready" : "Could not check");
                    }
            }
          />
          <SettingsRow
            icon="sparkles-outline"
            title="What's new"
            subtitle={`Version ${LATEST_VERSION} · see what changed`}
            onPress={() => setWhatsNewOpen(true)}
            last
          />
        </Card>
        <WhatsNewModal visible={whatsNewOpen} onClose={() => setWhatsNewOpen(false)} startWithHistory />

        <SectionTitle>Data</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="archive-outline"
            title="Archive"
            subtitle={archivedItems.length ? `${archivedItems.length} archived entr${archivedItems.length === 1 ? "y" : "ies"}` : "Entries hidden from your daily vault"}
            onPress={onArchive}
          />
          <SettingsRow
            icon="trash-outline"
            title="Trash Bin (30-Day Recovery)"
            subtitle="Restore or permanently erase deleted items"
            onPress={offline ? undefined : onTrash}
          />
          <SettingsRow
            icon="folder-outline"
            title="Folders"
            subtitle="Organise entries; deleting a folder never deletes entries"
            onPress={offline ? undefined : onFolders}
          />
          <SettingsRow
            icon="link-outline"
            title="Shared links"
            subtitle="Revoke links and see when they were opened"
            onPress={offline ? undefined : onShares}
          />
          <SettingsRow
            icon="notifications-outline"
            title="Security notifications"
            subtitle="New sign-ins, signed-out devices, PIN changes, breaches"
            onPress={offline ? undefined : onNotifications}
          />
          <SettingsRow
            icon="sync-outline"
            title="Sync status"
            subtitle="Pending changes, conflicts and last sync"
            onPress={onSync}
          />
          <SettingsRow
            icon="phone-portrait-outline"
            title="Devices & sessions"
            subtitle="See where you are signed in and sign devices out"
            onPress={offline ? undefined : onDevices}
          />
          <SettingsRow
            icon="shield-checkmark-outline"
            title="Export encrypted (.ssevault)"
            subtitle="AES-256-GCM backup with integrity check"
            onPress={offline ? undefined : () => setEncModal(true)}
          />
          <SettingsRow
            icon="download-outline"
            title="Import passwords"
            subtitle="CSV, JSON backup, or encrypted .ssevault file"
            onPress={offline ? undefined : onImport}
          />
          <SettingsRow
            icon="share-outline"
            title="Export JSON backup"
            onPress={offline ? undefined : () => doExport("json")}
          />
          <SettingsRow
            icon="document-text-outline"
            title="Export CSV"
            onPress={offline ? undefined : () => doExport("csv")}
            last
          />
        </Card>

        <SectionTitle>Offline access</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="cloud-offline-outline"
            title="Keep an encrypted offline copy"
            subtitle={`Read your vault without internet. Last synced: ${ago}`}
            right={
              <Switch
                value={offlineOn}
                trackColor={{ true: c.accent, false: c.border }}
                thumbColor="#fff"
                onValueChange={toggleOffline}
              />
            }
          />
          <SettingsRow
            icon="trash-outline"
            title="Erase offline copy"
            danger
            last
            onPress={() =>
              Alert.alert(
                "Erase offline copy?",
                "You'll need an internet connection to open your vault until it syncs again.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Erase",
                    style: "destructive",
                    onPress: async () => {
                      await clearOffline();
                      toast.show("Offline copy erased");
                    },
                  },
                ]
              )
            }
          />
        </Card>
        {offline && (
          <Button
            title="Reconnect now"
            icon="wifi"
            variant="ghost"
            onPress={reconnect}
            style={{ marginTop: 12 }}
          />
        )}

        <SectionTitle>Recent Security Activity (24h · Auto-Deleted)</SectionTitle>
        <Card style={{ gap: 8 }}>
          {activity.length === 0 ? (
            <Text style={{ color: c.muted, fontSize: 12 }}>
              {offline ? "Reconnect to view security activity." : "No events in the last 24 hours. Older activities are deleted automatically."}
            </Text>
          ) : (
            activity.slice(0, 10).map((ev) => (
              <View
                key={ev.id}
                style={{
                  borderBottomWidth: 1,
                  borderBottomColor: c.border,
                  paddingBottom: 6,
                }}
              >
                <Text style={{ color: c.text, fontSize: 12, fontWeight: "700" }}>{ev.label}</Text>
                <Text style={{ color: c.faint, fontSize: 10, marginTop: 2 }}>
                  {ev.client === "native" ? "Android APK" : "Web"} · {new Date(ev.createdAt).toLocaleString()}
                </Text>
              </View>
            ))
          )}
        </Card>

        <SectionTitle>About &amp; Auto-Updates</SectionTitle>
        <Card style={{ padding: 0 }}>
          <SettingsRow
            icon="cloud-download-outline"
            title="Auto-download updates on open"
            subtitle="Automatically downloads new APK with a live progress bar on launch"
            right={
              <Switch
                value={updater.autoDownloadOnOpen}
                trackColor={{ true: c.accent, false: c.border }}
                thumbColor="#fff"
                onValueChange={(v) => {
                  void updater.setAutoDownloadOnOpen(v);
                  toast.show(v ? "Auto-download on open enabled" : "Manual update download enabled");
                }}
              />
            }
          />
          <SettingsRow
            icon="refresh-circle-outline"
            title="Check for updates"
            subtitle={
              updater.stage === "downloading"
                ? `Downloading v${updater.latest?.version} · ${Math.round(updater.progress * 100)}%`
                : `Installed version v${currentVersion()}`
            }
            onPress={
              updater.stage === "downloading"
                ? updater.openModal
                : checking
                  ? undefined
                  : checkUpdates
            }
          />
          <SettingsRow
            icon="globe-outline"
            title="Open web vault"
            onPress={() => Linking.openURL(`${API_BASE}/vault/settings`)}
            last
          />
        </Card>

        <Button
          title="Sign out"
          icon="log-out-outline"
          variant="danger"
          style={{ marginTop: 24 }}
          onPress={() =>
            Alert.alert(
              "Sign out?",
              "You'll need to sign in with SSE Accounts again and your offline copy will be erased.",
              [
                { text: "Cancel", style: "cancel" },
                { text: "Sign out", style: "destructive", onPress: signOut },
              ]
            )
          }
        />
      </ScrollView>

      <Modal
        visible={bioModal}
        animationType="slide"
        onRequestClose={() => setBioModal(false)}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: c.bg,
            paddingTop: 60,
            alignItems: "center",
          }}
        >
          <View style={{ position: "absolute", top: 40, left: 8 }}>
            <IconButton
              icon="close"
              onPress={() => {
                setBioModal(false);
                setPin("");
              }}
            />
          </View>
          <Text
            style={{
              color: c.text,
              fontSize: 22,
              fontWeight: "800",
              marginTop: 40,
            }}
          >
            Confirm your PIN
          </Text>
          <Text style={{ color: c.muted, marginVertical: 8 }}>
            Enter your Vault PIN to enable biometric unlock.
          </Text>
          <Text style={{ color: c.danger, height: 36 }}>{error || ""}</Text>
          <PinPad value={pin} onChange={onBioPin} />
        </View>
      </Modal>

      <ChangePin
        visible={pinModal}
        onClose={() => setPinModal(false)}
        onDone={() => toast.show("PIN changed")}
      />
      <Modal visible={encModal} transparent animationType="fade" onRequestClose={() => setEncModal(false)}>
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "center", padding: 20 }}>
          <Card style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>Encrypted .ssevault Backup</Text>
              <IconButton icon="close" onPress={() => setEncModal(false)} />
            </View>
            <Text style={{ color: c.muted, fontSize: 12 }}>
              Protected with AES-256-GCM + PBKDF2. Remember this passphrase to restore later.
            </Text>
            <Field
              label="BACKUP PASSPHRASE (MIN 6 CHARS)"
              value={encPass}
              onChangeText={setEncPass}
              placeholder="Choose a strong passphrase..."
              secureTextEntry
            />
            <Button title="Export Encrypted Backup" icon="lock-closed-outline" loading={encBusy} onPress={doEncryptedExport} />
          </Card>
        </View>
      </Modal>
      <Modal visible={sqModal} animationType="slide" onRequestClose={() => setSqModal(false)}>
        <View style={{ flex: 1, backgroundColor: c.bg, paddingTop: 44 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 8,
              paddingBottom: 8,
              borderBottomWidth: 1,
              borderBottomColor: c.border,
            }}
          >
            <IconButton icon="close" onPress={() => setSqModal(false)} label="Close" />
            <Text style={{ color: c.text, fontSize: 17, fontWeight: "800", flex: 1, textAlign: "center" }}>
              Security Questions
            </Text>
            <View style={{ width: 40 }} />
          </View>
          <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
            <View
              style={{
                backgroundColor: c.accentSoft,
                borderWidth: 1,
                borderColor: c.accentBorder,
                borderRadius: 12,
                padding: 12,
              }}
            >
              <Text style={{ color: c.accentLabel, fontSize: 12, fontWeight: "800" }}>
                Answers are NOT case-sensitive (uppercase and lowercase letters are treated identically).
              </Text>
            </View>

            <Card style={{ gap: 8 }}>
              <Text style={{ color: c.muted, fontSize: 11, fontWeight: "800" }}>QUESTION 1 (TAP TO PICK OR TYPE CUSTOM)</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                {DEFAULT_SECURITY_QUESTIONS.slice(0, 4).map((q) => (
                  <Chip key={q} label={q} active={sq1 === q} onPress={() => setSq1(q)} />
                ))}
              </ScrollView>
              <Field value={sq1} onChangeText={setSq1} placeholder="Security Question 1" autoCapitalize="sentences" />
              <Field value={ans1} onChangeText={setAns1} placeholder="Answer 1 (not case-sensitive)" />
            </Card>

            <Card style={{ gap: 8 }}>
              <Text style={{ color: c.muted, fontSize: 11, fontWeight: "800" }}>QUESTION 2 (TAP TO PICK OR TYPE CUSTOM)</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                {DEFAULT_SECURITY_QUESTIONS.slice(4).map((q) => (
                  <Chip key={q} label={q} active={sq2 === q} onPress={() => setSq2(q)} />
                ))}
              </ScrollView>
              <Field value={sq2} onChangeText={setSq2} placeholder="Security Question 2" autoCapitalize="sentences" />
              <Field value={ans2} onChangeText={setAns2} placeholder="Answer 2 (not case-sensitive)" />
            </Card>

            <Button
              title="Save Security Questions"
              icon="shield-checkmark-outline"
              onPress={async () => {
                if (sq1.trim().length < 5 || sq2.trim().length < 5 || ans1.trim().length < 2 || ans2.trim().length < 2) {
                  Alert.alert("Incomplete", "Enter both questions and answers (min 2 chars each).");
                  return;
                }
                const ok = await setSecurityQuestions([
                  { question: sq1.trim(), answer: ans1.trim() },
                  { question: sq2.trim(), answer: ans2.trim() },
                ]);
                if (ok) {
                  setAns1("");
                  setAns2("");
                  setSqModal(false);
                  toast.show("Security questions saved!");
                }
              }}
            />
          </ScrollView>
        </View>
      </Modal>
      <Toast message={toast.msg} />
    </View>
  );
}

function ChangePin({
  visible,
  onClose,
  onDone,
}: {
  visible: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const { changePin, error, clearError, busy } = useAuth();
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [pin, setPin] = useState("");
  const [msg, setMsg] = useState("");

  const reset = () => {
    setStep(0);
    setCur("");
    setNext("");
    setPin("");
    setMsg("");
    clearError();
  };
  const close = () => {
    reset();
    onClose();
  };

  const onChange = async (v: string) => {
    setPin(v);
    setMsg("");
    clearError();
    if (v.length < 6) return;
    if (step === 0) {
      setCur(v);
      setPin("");
      setStep(1);
      return;
    }
    if (step === 1) {
      if (v === cur) {
        setMsg("The new PIN must be different.");
        setPin("");
        return;
      }
      setNext(v);
      setPin("");
      setStep(2);
      return;
    }
    if (v !== next) {
      setMsg("PINs didn't match. Choose your new PIN again.");
      setPin("");
      setNext("");
      setStep(1);
      return;
    }
    const ok = await changePin(cur, next, v);
    if (ok) {
      onDone();
      close();
    } else {
      setPin("");
      setCur("");
      setNext("");
      setStep(0);
    }
  };

  const titles = [
    "Enter your current PIN",
    "Choose a new PIN",
    "Confirm the new PIN",
  ];
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close}>
      <View
        style={{
          flex: 1,
          backgroundColor: c.bg,
          paddingTop: 60,
          alignItems: "center",
        }}
      >
        <View style={{ position: "absolute", top: 40, left: 8 }}>
          <IconButton icon="close" onPress={close} />
        </View>
        <Text
          style={{
            color: c.faint,
            fontSize: 12,
            fontWeight: "700",
            marginTop: 40,
          }}
        >
          STEP {step + 1} OF 3
        </Text>
        <Text
          style={{
            color: c.text,
            fontSize: 22,
            fontWeight: "800",
            marginTop: 6,
          }}
        >
          {titles[step]}
        </Text>
        <Text
          style={{
            color: c.danger,
            height: 50,
            textAlign: "center",
            paddingHorizontal: 30,
            marginTop: 10,
          }}
        >
          {msg || error || ""}
        </Text>
        <PinPad value={pin} onChange={busy ? () => {} : onChange} />
      </View>
    </Modal>
  );
}
