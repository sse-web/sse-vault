import React, { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, RefreshControl, Text, View } from "react-native";
import { api } from "../api";
import type { DeviceSession } from "../types";
import { Banner, Button, Card, Empty, IconButton, Toast, useToast } from "../ui";
import { c } from "../theme";

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export default function Devices({ onBack }: { onBack: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<DeviceSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.devices();
      setList(res.sessions);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const active = list.filter((s) => s.status === "active");
  const others = active.filter((s) => !s.current);

  const revoke = (s: DeviceSession) => {
    Alert.alert("Sign out this device?", `${s.deviceName} will be signed out immediately.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: async () => {
          setBusy(s.id);
          try {
            await api.revokeDevice(s.id);
            toast.show("Device signed out");
            await load();
          } catch (e) {
            Alert.alert("Could not sign out", (e as Error).message);
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  };

  const revokeAll = () => {
    Alert.alert("Sign out all other devices?", `${others.length} device(s) will be signed out. This device stays signed in.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out all",
        style: "destructive",
        onPress: async () => {
          setBusy("all");
          try {
            const res = await api.revokeOtherDevices();
            toast.show(`Signed out ${res.revokedCount} device(s)`);
            await load();
          } catch (e) {
            Alert.alert("Could not sign out", (e as Error).message);
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>
          Devices &amp; Sessions
        </Text>
        <View style={{ width: 40 }} />
      </View>

      <FlatList
        data={active}
        keyExtractor={(i) => i.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor={c.accent} />}
        contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 10 }}
        ListHeaderComponent={
          <View style={{ gap: 10, marginBottom: 4 }}>
            <Text style={{ color: c.textMuted, fontSize: 12 }}>
              Browsers and apps signed in to your vault. Sign out anything you do not recognise.
            </Text>
            {error ? <Banner icon="alert-circle-outline" color={c.danger} title="Could not load devices" body={error} action="Retry" onAction={load} /> : null}
            {others.length > 0 ? (
              <Button
                title={`Sign out all other devices (${others.length})`}
                icon="log-out-outline"
                variant="danger"
                loading={busy === "all"}
                onPress={revokeAll}
                style={{ height: 42 }}
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          loading || error ? null : (
            <Empty icon="phone-portrait-outline" title="No active sessions" body="Pull down to refresh." />
          )
        }
        renderItem={({ item: s }) => (
          <Card>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>
              {s.deviceName}
              {s.current ? "  ·  This device" : ""}
            </Text>
            <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 4 }}>
              {s.browser || (s.client === "native" ? "SSE Vault app" : "Browser")} ·{" "}
              {s.client === "native" ? "App" : s.client === "desktop" ? "Desktop" : "Web"}
            </Text>
            <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 2 }}>
              Last active: {s.current ? "now" : ago(s.lastActiveAt)}
            </Text>
            <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 2 }}>
              Signed in: {s.createdApproximate ? "before " : ""}
              {new Date(s.createdAt).toLocaleString()}
            </Text>
            {s.ipHint ? (
              <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 2 }}>Network: {s.ipHint}</Text>
            ) : null}
            {!s.current ? (
              <Button
                title="Sign out"
                icon="log-out-outline"
                variant="danger"
                loading={busy === s.id}
                onPress={() => revoke(s)}
                style={{ marginTop: 10, height: 40 }}
              />
            ) : null}
          </Card>
        )}
      />
      <Toast message={toast.msg} />
    </View>
  );
}
