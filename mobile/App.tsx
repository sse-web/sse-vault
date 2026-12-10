import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Animated, BackHandler, Keyboard, Pressable, Text, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import * as ScreenCapture from "expo-screen-capture";
import { PrefsProvider, usePrefs } from "./src/prefs";
import { UpdateModal, UpdateRunningBar, UpdaterProvider } from "./src/Update";
import { OtaBanner, OtaProvider } from "./src/ota";
import { Enter } from "./src/anim";
import { GlassBackground, GlassBlur } from "./src/glass";
import { AuthProvider, useAuth } from "./src/auth";
import { VaultProvider, useVault } from "./src/vault";
import { c } from "./src/theme";
import SignIn from "./src/screens/SignIn";
import PinScreen from "./src/screens/Pin";
import Home from "./src/screens/Home";
import Domain from "./src/screens/Domain";
import Authenticator from "./src/screens/Authenticator";
import Health from "./src/screens/Health";
import Detail from "./src/screens/Detail";
import Form from "./src/screens/Form";
import Import from "./src/screens/Import";
import Settings from "./src/screens/Settings";
import Trash from "./src/screens/Trash";
import Archive from "./src/screens/Archive";
import Devices from "./src/screens/Devices";
import { ReauthProvider } from "./src/reauth";
import Notifications from "./src/screens/Notifications";
import Folders from "./src/screens/Folders";
import SharedLinks from "./src/screens/SharedLinks";
import Sync from "./src/screens/Sync";
import { useReduceMotion, useResponsive } from "./src/responsive";
import { WhatsNewModal, useWhatsNewAutoOpen } from "./src/WhatsNew";

type Tab = "vault" | "auth" | "security" | "settings";
type Overlay =
  | { kind: "detail"; id: string; prev?: Overlay }
  | { kind: "domain"; domainKey: string }
  | { kind: "devices" }
  | { kind: "notifications" }
  | { kind: "folders" }
  | { kind: "shares" }
  | { kind: "sync" }
  | {
      kind: "form";
      id?: string;
      presetUrl?: string;
      presetEmail?: string;
      presetPassword?: string;
      lockedDomain?: string;
      presetParentId?: string;
      prev?: Overlay;
    }
  | { kind: "import" }
  | { kind: "trash" }
  | { kind: "archive"; prev?: Overlay }
  | null;

// Survives theme-change remounts so you stay on the same tab.
let lastTab: Tab = "vault";

/** Always-visible sync state (hidden only when everything is up to date). Tapping acts on the state. */
function SyncBar({ onOpenSync }: { onOpenSync: () => void }) {
  const { offline, reconnect, busy } = useAuth();
  const { syncStatus, syncQueue } = useVault();
  if (syncStatus.state === "synced") return null;
  const tint = { ok: c.ok, info: c.info, warn: c.warn, danger: c.danger }[syncStatus.tone];
  const icon =
    syncStatus.state === "offline" ? "cloud-offline" : syncStatus.state === "conflict" ? "git-compare" : syncStatus.state === "error" ? "alert-circle" : "sync";
  const action =
    syncStatus.state === "offline" ? "Reconnect" : syncStatus.state === "conflict" ? "Review" : syncStatus.state === "syncing" ? "" : "Details";
  const onPress = () => {
    if (syncStatus.state === "offline") void reconnect();
    else if (syncStatus.state === "retrying" || syncStatus.state === "error" || syncStatus.state === "pending") void syncQueue({ force: true });
    else onOpenSync();
  };
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onOpenSync}
      accessibilityRole="button"
      accessibilityLabel={`${syncStatus.label}. ${syncStatus.detail}`}
      accessibilityHint="Double tap to act. Touch and hold for sync details."
      accessibilityLiveRegion="polite"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 16,
        minHeight: 44,
        paddingVertical: 8,
        backgroundColor: tint + "26",
        borderBottomWidth: 1,
        borderBottomColor: tint + "55",
      }}
    >
      <Ionicons name={icon} size={16} color={tint} />
      <Text style={{ color: c.text, fontSize: 12, flex: 1 }} numberOfLines={2} maxFontSizeMultiplier={1.4}>
        {syncStatus.label}
        {syncStatus.detail ? ` · ${syncStatus.detail}` : ""}
      </Text>
      <Text style={{ color: tint, fontWeight: "800", fontSize: 12 }} maxFontSizeMultiplier={1.4}>
        {busy ? "Working…" : action}
      </Text>
    </Pressable>
  );
}

type TabDef = {
  id: Tab;
  label: string;
  icon: React.ComponentProps<typeof Ionicons>["name"];
};

/** Floating pill navigation with a raised centre "+" button. */
function FloatingTabBar({
  tabs,
  active,
  onChange,
  onAdd,
}: {
  tabs: TabDef[];
  active: Tab;
  onChange: (t: Tab) => void;
  onAdd: () => void;
}) {
  const [kbd, setKbd] = useState(false);
  useEffect(() => {
    const a = Keyboard.addListener("keyboardDidShow", () => setKbd(true));
    const b = Keyboard.addListener("keyboardDidHide", () => setKbd(false));
    return () => {
      a.remove();
      b.remove();
    };
  }, []);
  if (kbd) return null; // never sit on top of the keyboard

  const item = (t: TabDef) => (
    <TabItem key={t.id} tab={t} on={active === t.id} onPress={() => onChange(t.id)} />
  );

  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", left: 14, right: 14, bottom: 12 }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          padding: 6,
          borderRadius: 999,
          backgroundColor: c.card,
          borderWidth: 1,
          borderColor: c.borderStrong,
          overflow: "hidden",
          elevation: 14,
          shadowColor: "#000",
          shadowOpacity: 0.35,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 6 },
        }}
      >
        <GlassBlur intensity={75} />
        {item(tabs[0])}
        {item(tabs[1])}
        <Pressable
          onPress={onAdd}
          accessibilityRole="button"
          accessibilityLabel="Add new entry"
          style={({ pressed }) => ({
            width: 50,
            height: 50,
            borderRadius: 25,
            marginHorizontal: 6,
            backgroundColor: c.accent,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.85 : 1,
            elevation: 4,
          })}
        >
          <Ionicons name="add" size={28} color={c.accentText} />
        </Pressable>
        {item(tabs[2])}
        {item(tabs[3])}
      </View>
    </View>
  );
}

/** One tab: the highlight pill fades in and the icon springs when selected. */
function TabItem({ tab, on, onPress }: { tab: TabDef; on: boolean; onPress: () => void }) {
  const a = useRef(new Animated.Value(on ? 1 : 0)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion) a.setValue(on ? 1 : 0);
    else Animated.spring(a, { toValue: on ? 1 : 0, useNativeDriver: true, speed: 18, bounciness: 9 }).start();
  }, [on, a, reduceMotion]);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="tab"
      accessibilityLabel={tab.label}
      accessibilityState={{ selected: on }}
      hitSlop={{ top: 6, bottom: 6 }}
      style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 7, minHeight: 52 }}
    >
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 2,
          right: 2,
          borderRadius: 999,
          backgroundColor: c.accentSoft,
          opacity: a,
          transform: [{ scale: a.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) }],
        }}
      />
      <Animated.View
        style={{
          transform: [
            { scale: a.interpolate({ inputRange: [0, 1], outputRange: [1, 1.16] }) },
            { translateY: a.interpolate({ inputRange: [0, 1], outputRange: [0, -1.5] }) },
          ],
        }}
      >
        <Ionicons name={tab.icon} size={21} color={on ? c.accent : c.faint} />
      </Animated.View>
      <Text style={{ color: on ? c.accent : c.faint, fontSize: 10, fontWeight: "700", marginTop: 1 }} maxFontSizeMultiplier={1.3}>{tab.label}</Text>
    </Pressable>
  );
}

/** Vertical navigation for tablets, foldables and landscape (>= 840dp wide). */
function NavRail({ tabs, active, onChange, onAdd }: { tabs: TabDef[]; active: Tab; onChange: (t: Tab) => void; onAdd: () => void }) {
  return (
    <View
      accessibilityRole="tablist"
      style={{ width: 88, paddingVertical: 12, alignItems: "center", gap: 6, backgroundColor: c.card, borderRightWidth: 1, borderRightColor: c.border }}
    >
      <Pressable
        onPress={onAdd}
        accessibilityRole="button"
        accessibilityLabel="Add new entry"
        style={({ pressed }) => ({ width: 56, height: 56, borderRadius: 28, backgroundColor: c.accent, alignItems: "center", justifyContent: "center", marginBottom: 10, opacity: pressed ? 0.85 : 1 })}
      >
        <Ionicons name="add" size={28} color={c.accentText} />
      </Pressable>
      {tabs.map((t) => {
        const on = active === t.id;
        return (
          <Pressable
            key={t.id}
            onPress={() => onChange(t.id)}
            accessibilityRole="tab"
            accessibilityLabel={t.label}
            accessibilityState={{ selected: on }}
            style={{ width: 76, minHeight: 56, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: on ? c.accentSoft : "transparent" }}
          >
            <Ionicons name={t.icon} size={22} color={on ? c.accent : c.faint} />
            <Text style={{ color: on ? c.accent : c.faint, fontSize: 11, fontWeight: "700", marginTop: 2 }} maxFontSizeMultiplier={1.3}>{t.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const TAB_ORDER: Tab[] = ["vault", "auth", "security", "settings"];

function Main() {
  const { cls, maxWidth } = useResponsive();
  const [tab, setTabState] = useState<Tab>(lastTab);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [whatsNewOpen, closeWhatsNew] = useWhatsNewAutoOpen(true);
  const [tabDir, setTabDir] = useState<-1 | 0 | 1>(0);
  const setTab = (t: Tab) => {
    if (t !== lastTab) setTabDir(TAB_ORDER.indexOf(t) > TAB_ORDER.indexOf(lastTab) ? 1 : -1);
    lastTab = t;
    setTabState(t);
  };

  const back = (): boolean => {
    if (!overlay) return false;
    if (overlay.kind === "detail" || overlay.kind === "form" || overlay.kind === "archive") {
      setOverlay(overlay.prev ?? null);
    } else {
      setOverlay(null);
    }
    return true;
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (back()) return true;
      if (tab !== "vault") {
        setTab("vault");
        return true;
      }
      return false;
    });
    return () => sub.remove();
  });

  const openDetail = (id: string, prev?: Overlay) =>
    setOverlay({ kind: "detail", id, prev });

  let body: React.ReactNode;
  if (overlay?.kind === "detail") {
    body = (
      <Detail
        id={overlay.id}
        onBack={back}
        onEdit={() => setOverlay({ kind: "form", id: overlay.id, prev: overlay })}
        onOpen={(id) => openDetail(id, overlay)}
        onOpenDomain={(d) => setOverlay({ kind: "domain", domainKey: d })}
        onGoHome={() => {
          setOverlay(null);
          setTab("vault");
        }}
        onConnectNew={(parentId) =>
          setOverlay({ kind: "form", presetParentId: parentId, prev: overlay })
        }
      />
    );
  } else if (overlay?.kind === "domain") {
    body = (
      <Domain
        domainKey={overlay.domainKey}
        onBack={back}
        onOpen={(id) => openDetail(id, overlay)}
        onAdd={(lockedDomain) =>
          setOverlay({ kind: "form", lockedDomain, prev: overlay })
        }
      />
    );
  } else if (overlay?.kind === "form") {
    body = (
      <Form
        id={overlay.id}
        presetUrl={overlay.presetUrl}
        presetEmail={overlay.presetEmail}
        presetPassword={overlay.presetPassword}
        lockedDomain={overlay.lockedDomain}
        presetParentId={overlay.presetParentId}
        onClose={back}
      />
    );
  } else if (overlay?.kind === "import") {
    body = <Import onClose={back} />;
  } else if (overlay?.kind === "trash") {
    body = <Trash onBack={back} />;
  } else if (overlay?.kind === "folders") {
    body = <Folders onBack={back} />;
  } else if (overlay?.kind === "shares") {
    body = <SharedLinks onBack={back} />;
  } else if (overlay?.kind === "sync") {
    body = <Sync onBack={back} />;
  } else if (overlay?.kind === "notifications") {
    body = <Notifications onBack={back} />;
  } else if (overlay?.kind === "devices") {
    body = <Devices onBack={back} />;
  } else if (overlay?.kind === "archive") {
    body = <Archive onBack={back} onOpen={(id) => openDetail(id, overlay)} />;
  } else {
    const tabs: TabDef[] = [
      { id: "vault", label: "Vault", icon: "key" },
      { id: "auth", label: "2FA", icon: "timer" },
      { id: "security", label: "Security", icon: "shield-checkmark" },
      { id: "settings", label: "Settings", icon: "settings" },
    ];
    body = (
      <View style={{ flex: 1 }}>
        <Enter key={tab} dir={tabDir}>
          {tab === "vault" && (
            <Home
              onOpen={(id) => openDetail(id)}
              onOpenGroup={(d) => setOverlay({ kind: "domain", domainKey: d })}
              onSecurity={() => setTab("security")}
              onAuthTab={() => setTab("auth")}
              onTrash={() => setOverlay({ kind: "trash" })}
              onArchive={() => setOverlay({ kind: "archive" })}
              onSaveCaptured={(presetUrl, presetEmail, presetPassword) =>
                setOverlay({ kind: "form", presetUrl, presetEmail, presetPassword })
              }
            />
          )}
          {tab === "auth" && (
            <Authenticator onOpen={(id) => openDetail(id)} />
          )}
          {tab === "security" && <Health onOpen={(id) => openDetail(id)} />}
          {tab === "settings" && (
            <Settings
              onImport={() => setOverlay({ kind: "import" })}
              onTrash={() => setOverlay({ kind: "trash" })}
              onArchive={() => setOverlay({ kind: "archive" })}
              onDevices={() => setOverlay({ kind: "devices" })}
              onNotifications={() => setOverlay({ kind: "notifications" })}
              onFolders={() => setOverlay({ kind: "folders" })}
              onShares={() => setOverlay({ kind: "shares" })}
              onSync={() => setOverlay({ kind: "sync" })}
            />
          )}
        </Enter>
        {cls !== "expanded" ? (
          <FloatingTabBar
            tabs={tabs}
            active={tab}
            onChange={setTab}
            onAdd={() => setOverlay({ kind: "form" })}
          />
        ) : null}
      </View>
    );
    if (cls === "expanded") {
      const inner = body;
      body = (
        <View style={{ flex: 1, flexDirection: "row" }}>
          <NavRail tabs={tabs} active={tab} onChange={setTab} onAdd={() => setOverlay({ kind: "form" })} />
          <View style={{ flex: 1 }}>{inner}</View>
        </View>
      );
    }
  }

  const overlayKey = overlay
    ? `${overlay.kind}:${"id" in overlay ? (overlay.id ?? "") : ""}${"domainKey" in overlay ? overlay.domainKey : ""}`
    : null;

  return (
    <View style={{ flex: 1 }}>
      <SyncBar onOpenSync={() => setOverlay({ kind: "sync" })} />
      <WhatsNewModal visible={whatsNewOpen} onClose={closeWhatsNew} />
      {/* Phone layouts are centred in a readable column on larger windows instead of stretching edge to edge. */}
      <View style={{ flex: 1, alignItems: "center" }}>
        <View style={{ flex: 1, width: "100%", maxWidth: cls === "expanded" && !overlay ? undefined : maxWidth }}>
          {overlayKey ? (
            <Enter key={overlayKey} dir={1}>
              {body}
            </Enter>
          ) : (
            body
          )}
        </View>
      </View>
    </View>
  );
}

class ScreenErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: c.glass ? "transparent" : c.bg }}>
          <Ionicons name="warning-outline" size={44} color={c.danger} />
          <Text style={{ color: c.text, fontSize: 18, fontWeight: "800", marginTop: 12 }}>
            Something went wrong
          </Text>
          <Text style={{ color: c.muted, fontSize: 12, textAlign: "center", marginTop: 8 }}>
            {this.state.error.message || "Unexpected rendering error."}
          </Text>
          <Pressable
            onPress={() => {
              lastTab = "vault";
              this.setState({ error: null });
            }}
            style={{
              marginTop: 20,
              backgroundColor: c.accent,
              paddingHorizontal: 20,
              paddingVertical: 12,
              borderRadius: 12,
            }}
          >
            <Text style={{ color: c.accentText, fontWeight: "800", fontSize: 14 }}>
              Return to Vault
            </Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}

function Root() {
  const { phase } = useAuth();
  const { themeVersion } = usePrefs();
  if (phase === "loading")
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator color={c.accent} size="large" />
      </View>
    );
  if (phase === "signedOut") return <SignIn />;
  if (phase === "pinSetup" || phase === "pinReset" || phase === "locked") return <PinScreen />;
  return (
    <VaultProvider>
      <ReauthProvider>
        <ScreenErrorBoundary>
          <Main key={themeVersion} />
        </ScreenErrorBoundary>
      </ReauthProvider>
    </VaultProvider>
  );
}

function Shell() {
  usePrefs(); // re-render with new colours & radii when the theme changes
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <StatusBar style={c.isLight ? "dark" : "light"} />
      <GlassBackground />
      <SafeAreaView style={{ flex: 1, backgroundColor: c.glass ? "transparent" : c.bg }}>
        <UpdateRunningBar />
        <OtaBanner />
        <Root />
        <UpdateModal />
      </SafeAreaView>
    </View>
  );
}

export default function App() {
  // Block screenshots and hide the app preview in the recents switcher.
  useEffect(() => {
    void ScreenCapture.preventScreenCaptureAsync().catch(() => {});
  }, []);
  return (
    <SafeAreaProvider>
      <PrefsProvider>
        <AuthProvider>
          <OtaProvider>
          <UpdaterProvider>
            <Shell />
          </UpdaterProvider>
          </OtaProvider>
        </AuthProvider>
      </PrefsProvider>
    </SafeAreaProvider>
  );
}
