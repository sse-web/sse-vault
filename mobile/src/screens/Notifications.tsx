import React, { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, RefreshControl, Switch, Text, View } from "react-native";
import { api } from "../api";
import { Banner, Button, Card, Empty, IconButton } from "../ui";
import { c } from "../theme";

type Note = Awaited<ReturnType<typeof api.notifications>>["notifications"][number];
type Prefs = Awaited<ReturnType<typeof api.notificationPrefs>>;

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export default function Notifications({ onBack }: { onBack: () => void }) {
  const [list, setList] = useState<Note[]>([]);
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showPrefs, setShowPrefs] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [n, p] = await Promise.all([api.notifications(), api.notificationPrefs()]);
      setList(n.notifications);
      setPrefs(p);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const unread = list.filter((n) => !n.read).length;

  const toggle = async (type: string, inApp: boolean, email: boolean) => {
    try {
      const next = await api.setNotificationPref(type, inApp, email);
      setPrefs(next);
    } catch (e) {
      Alert.alert("Could not save", (e as Error).message);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>
          Security notifications
        </Text>
        <View style={{ width: 40 }} />
      </View>
      <FlatList
        data={showPrefs ? [] : list}
        keyExtractor={(n) => n.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor={c.accent} />}
        contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 10 }}
        ListHeaderComponent={
          <View style={{ gap: 10 }}>
            {error ? (
              <Banner icon="alert-circle-outline" color={c.danger} title="Could not load" body={error} action="Retry" onAction={load} />
            ) : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                title={showPrefs ? "Back to alerts" : "Settings"}
                icon={showPrefs ? "notifications-outline" : "settings-outline"}
                variant="ghost"
                onPress={() => setShowPrefs((v) => !v)}
                style={{ flex: 1, height: 40 }}
              />
              {!showPrefs && unread > 0 ? (
                <Button
                  title="Mark all read"
                  icon="checkmark-done-outline"
                  variant="ghost"
                  onPress={async () => {
                    await api.markNotificationsRead().catch(() => null);
                    void load();
                  }}
                  style={{ flex: 1, height: 40 }}
                />
              ) : null}
            </View>
            {showPrefs && prefs ? (
              <View style={{ gap: 10 }}>
                {!prefs.emailConfigured ? (
                  <Text style={{ color: c.muted, fontSize: 12 }}>
                    Email alerts are not set up on this server; only in-app alerts are delivered.
                  </Text>
                ) : null}
                {prefs.events.map((e) => (
                  <Card key={e.type}>
                    <Text style={{ color: c.text, fontSize: 14, fontWeight: "800" }}>{e.label}</Text>
                    <Text style={{ color: c.muted, fontSize: 12, marginTop: 2 }}>{e.description}</Text>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                      <Text style={{ color: c.text, fontSize: 13 }}>In-app</Text>
                      <Switch value={e.inApp} onValueChange={(v) => toggle(e.type, v, e.email)} />
                    </View>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ color: c.text, fontSize: 13 }}>Email</Text>
                      <Switch
                        value={e.email}
                        disabled={!prefs.emailConfigured || !e.emailEditable}
                        onValueChange={(v) => toggle(e.type, e.inApp, v)}
                      />
                    </View>
                  </Card>
                ))}
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          showPrefs || loading || error ? null : (
            <Empty icon="notifications-off-outline" title="No security alerts" body="New sign-ins, signed-out devices, PIN changes and breaches will appear here." />
          )
        }
        renderItem={({ item: n }) => (
          <Card>
            <Text style={{ color: n.severity === "critical" ? c.danger : c.text, fontSize: 14, fontWeight: "800" }}>
              {n.read ? "" : "● "}
              {n.title}
            </Text>
            <Text style={{ color: c.muted, fontSize: 12, marginTop: 4 }}>{n.body}</Text>
            <Text style={{ color: c.muted, fontSize: 11, marginTop: 4 }}>{ago(n.createdAt)}</Text>
          </Card>
        )}
      />
    </View>
  );
}
