import React, { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, RefreshControl, Text, TextInput, View } from "react-native";
import { api } from "../api";
import type { Folder } from "../types";
import { Banner, Button, Card, Empty, IconButton, Toast, useToast } from "../ui";
import { c } from "../theme";

export default function Folders({ onBack }: { onBack: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<Folder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await api.folders());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.show(ok);
      await load();
      return true;
    } catch (e) {
      Alert.alert("Could not do that", (e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = (f: Folder) =>
    Alert.alert(
      `Delete “${f.name}”?`,
      `Your ${f.itemCount} ${f.itemCount === 1 ? "entry is" : "entries are"} NOT deleted. They move to “No folder”.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete folder only", style: "destructive", onPress: () => void run(() => api.deleteFolder(f.id), "Folder deleted. Entries were kept.") },
      ]
    );

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text accessibilityRole="header" style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>Folders</Text>
        <View style={{ width: 40 }} />
      </View>
      <FlatList
        data={list}
        keyExtractor={(f) => f.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor={c.accent} />}
        contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 10 }}
        ListHeaderComponent={
          <View style={{ gap: 10, marginBottom: 4 }}>
            {error ? <Banner icon="alert-circle-outline" color={c.danger} title="Could not load folders" body={error} action="Retry" onAction={load} /> : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder="New folder name"
                placeholderTextColor={c.faint}
                maxLength={40}
                accessibilityLabel="New folder name"
                style={{ flex: 1, color: c.text, backgroundColor: c.card2, borderRadius: 10, borderWidth: 1, borderColor: c.border, paddingHorizontal: 12, minHeight: 44 }}
              />
              <Button
                title="Add"
                disabled={!name.trim() || busy}
                onPress={async () => {
                  if (await run(() => api.createFolder(name.trim()), "Folder created")) setName("");
                }}
                style={{ height: 44 }}
              />
            </View>
            <Text style={{ color: c.faint, fontSize: 11 }}>Folder names are not encrypted. Do not put secrets in them.</Text>
          </View>
        }
        ListEmptyComponent={loading || error ? null : <Empty icon="folder-outline" title="No folders yet" body="Create one above, then choose it when adding or editing an entry." />}
        renderItem={({ item: f }) => (
          <Card>
            {editId === f.id ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  value={editName}
                  onChangeText={setEditName}
                  maxLength={40}
                  autoFocus
                  accessibilityLabel="Folder name"
                  style={{ color: c.text, backgroundColor: c.card2, borderRadius: 10, borderWidth: 1, borderColor: c.border, paddingHorizontal: 12, minHeight: 44 }}
                />
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Button title="Save" disabled={!editName.trim() || busy} onPress={async () => { if (await run(() => api.renameFolder(f.id, editName.trim()), "Folder renamed")) setEditId(null); }} style={{ flex: 1, height: 40 }} />
                  <Button title="Cancel" variant="ghost" onPress={() => setEditId(null)} style={{ flex: 1, height: 40 }} />
                </View>
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>{f.name}</Text>
                  <Text style={{ color: c.muted, fontSize: 12 }}>{f.itemCount} {f.itemCount === 1 ? "entry" : "entries"}</Text>
                </View>
                <IconButton icon="pencil-outline" label={`Rename ${f.name}`} onPress={() => { setEditId(f.id); setEditName(f.name); }} />
                <IconButton icon="trash-outline" color={c.danger} label={`Delete ${f.name}`} onPress={() => confirmDelete(f)} />
              </View>
            )}
          </Card>
        )}
      />
      <Toast message={toast.msg} />
    </View>
  );
}
