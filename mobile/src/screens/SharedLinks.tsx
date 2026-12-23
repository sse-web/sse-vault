import React, { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, RefreshControl, Text, View } from "react-native";
import { api } from "../api";
import { useVault } from "../vault";
import type { ShareLink } from "../types";
import { Banner, Button, Card, Empty, IconButton, Toast, useToast } from "../ui";
import { c } from "../theme";

const LABEL: Record<ShareLink["status"], string> = { active: "Active", exhausted: "Fully used", expired: "Expired", revoked: "Revoked" };
const fmt = (iso: string) => new Date(iso).toLocaleString();

export default function SharedLinks({ onBack }: { onBack: () => void }) {
  const { allItems } = useVault();
  const toast = useToast();
  const [list, setList] = useState<ShareLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await api.shareLinks());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const revoke = (s: ShareLink) =>
    Alert.alert("Revoke this link?", "It stops working immediately.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Revoke",
        style: "destructive",
        onPress: async () => {
          setBusy(s.id);
          try {
            await api.revokeShare(s.id);
            toast.show("Link revoked");
            await load();
          } catch (e) {
            Alert.alert("Could not revoke", (e as Error).message);
          } finally {
            setBusy(null);
          }
        },
      },
    ]);

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text accessibilityRole="header" style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>Shared links</Text>
        <View style={{ width: 40 }} />
      </View>
      <FlatList
        data={list}
        keyExtractor={(s) => s.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor={c.accent} />}
        contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 10 }}
        ListHeaderComponent={error ? <Banner icon="alert-circle-outline" color={c.danger} title="Could not load links" body={error} action="Retry" onAction={load} /> : null}
        ListEmptyComponent={loading || error ? null : <Empty icon="link-outline" title="No shared links" body="Use Share on a login or note to create a time-limited, revocable link." />}
        renderItem={({ item: s }) => {
          const it = allItems.find((i) => i.id === s.itemId);
          return (
            <Card>
              <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>{it ? it.label || it.appName : "Deleted entry"}</Text>
              <Text style={{ color: s.status === "active" ? c.ok : c.muted, fontSize: 12, marginTop: 2 }}>
                {LABEL[s.status]}{s.hasPasscode ? " · passcode" : ""}
              </Text>
              <Text style={{ color: c.muted, fontSize: 12, marginTop: 2 }}>Created {fmt(s.createdAt)}</Text>
              <Text style={{ color: c.muted, fontSize: 12 }}>Expires {fmt(s.expiresAt)} · opened {s.viewCount}/{s.maxViews}</Text>
              {s.lastAccessedAt ? <Text style={{ color: c.muted, fontSize: 12 }}>Last opened {fmt(s.lastAccessedAt)}</Text> : null}
              {s.status === "active" ? (
                <Button title="Revoke" icon="ban-outline" variant="danger" loading={busy === s.id} onPress={() => revoke(s)} style={{ marginTop: 10, height: 40 }} />
              ) : null}
            </Card>
          );
        }}
      />
      <Toast message={toast.msg} />
    </View>
  );
}
