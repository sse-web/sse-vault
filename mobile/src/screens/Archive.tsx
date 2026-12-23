import React, { useMemo, useState } from "react";
import { Alert, FlatList, Pressable, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useVault } from "../vault";
import { useAuth } from "../auth";
import { usePrefs } from "../prefs";
import { Button, Card, Empty, IconButton, SiteIcon } from "../ui";
import { SwipeableRow, UndoSnack, useUndoSnack } from "../Swipe";
import { c, radius } from "../theme";

export default function Archive({
  onBack,
  onOpen,
}: {
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const { archivedItems, archiveItemsSafe, trashItemsSafe, restoreTrashedSafe } = useVault();
  const { offline } = useAuth();
  const { privacyBlur } = usePrefs();
  const snackbar = useUndoSnack();
  const [q, setQ] = useState("");

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const sorted = [...archivedItems].sort((a, b) =>
      (b.archivedAt || "").localeCompare(a.archivedAt || "")
    );
    if (!needle) return sorted;
    return sorted.filter((i) =>
      [i.label, i.appName, i.domainKey, i.email, i.username].some((v) =>
        (v || "").toLowerCase().includes(needle)
      )
    );
  }, [archivedItems, q]);

  const who = (i: { email: string | null; username: string | null; label: string }) =>
    i.email || i.username || i.label;

  const unarchive = async (id: string, name: string) => {
    try {
      await archiveItemsSafe([id], false);
      snackbar.show(`${name} restored to vault`, () => archiveItemsSafe([id], true));
    } catch (e) {
      Alert.alert("Error", (e as Error).message);
    }
  };

  const trash = async (id: string, name: string) => {
    try {
      await trashItemsSafe([id]);
      snackbar.show(
        `${name} moved to Trash`,
        offline ? undefined : () => restoreTrashedSafe([id])
      );
    } catch (e) {
      Alert.alert("Error", (e as Error).message);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>
          Archive
        </Text>
        <View style={{ width: 40 }} />
      </View>

      <FlatList
        data={list}
        keyExtractor={(i) => i.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, paddingBottom: 100 }}
        ListHeaderComponent={
          <View style={{ gap: 10, marginBottom: 12 }}>
            <Text style={{ color: c.muted, fontSize: 12, lineHeight: 18 }}>
              Archived entries are hidden from your vault, 2FA list, security check and Autofill, but
              stay safely stored. Swipe right to unarchive, left to move to Trash.
            </Text>
            {archivedItems.length > 0 && (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: c.card,
                  borderWidth: 1,
                  borderColor: c.borderStrong,
                  borderRadius: radius.lg,
                  paddingHorizontal: 12,
                }}
              >
                <Ionicons name="search" size={16} color={c.faint} />
                <TextInput
                  value={q}
                  onChangeText={setQ}
                  placeholder="Search archive..."
                  placeholderTextColor={c.faint}
                  autoCapitalize="none"
                  style={{ flex: 1, color: c.text, paddingVertical: 10, paddingHorizontal: 8, fontSize: 13 }}
                />
              </View>
            )}
          </View>
        }
        ListEmptyComponent={
          <Empty
            icon="archive-outline"
            title={archivedItems.length ? "No matches" : "Archive is empty"}
            body={
              archivedItems.length
                ? "Try a different search."
                : "Swipe a card to the right on your vault to archive it."
            }
          />
        }
        renderItem={({ item }) => {
          const name = who(item);
          return (
            <SwipeableRow
              style={{ marginBottom: 10 }}
              borderRadius={radius.xl}
              archiveLabel="Unarchive"
              archiveIcon="arrow-undo-outline"
              onArchive={() => unarchive(item.id, name)}
              onDelete={() => trash(item.id, name)}
            >
              <Card style={{ gap: 10 }}>
                <Pressable
                  onPress={() => onOpen(item.id)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
                >
                  <SiteIcon domain={item.domainKey} name={item.appName} size={42} />
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>
                      {item.label}
                    </Text>
                    <Text numberOfLines={1} style={{ color: c.muted, fontSize: 12 }}>
                      {privacyBlur ? "••••••••••" : item.email || item.username || item.domainKey}
                    </Text>
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={c.faint} />
                </Pressable>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Button
                    title="Unarchive"
                    icon="arrow-undo-outline"
                    onPress={() => void unarchive(item.id, name)}
                    style={{ flex: 1, height: 40 }}
                  />
                  <Button
                    title="Trash"
                    variant="danger"
                    onPress={() => void trash(item.id, name)}
                    style={{ flex: 1, height: 40 }}
                  />
                </View>
              </Card>
            </SwipeableRow>
          );
        }}
      />
      <UndoSnack snack={snackbar.snack} onHide={snackbar.hide} bottom={24} />
    </View>
  );
}
