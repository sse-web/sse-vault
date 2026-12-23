import React, { useState } from "react";
import { Alert, ScrollView, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useVault } from "../vault";
import { Banner, Button, Card, IconButton, SectionTitle, Toast, useToast } from "../ui";
import { c } from "../theme";
import { isSecretKey, relTime, type ConflictChoice, type SyncConflict, type SyncOp } from "../lib/sync-engine";

const FIELD_LABELS: Record<string, string> = {
  label: "Name", url: "Website", email: "Email", username: "Username", password: "Password", totpSecret: "2FA secret",
  notes: "Notes", category: "Category", favorite: "Favourite", archived: "Archived", tags: "Tags", folderId: "Folder",
  customFields: "Custom fields", hasPasskey: "Passkey", noteFormat: "Note format", securityCodes: "Backup codes",
};
const fieldLabel = (k: string) => FIELD_LABELS[k] ?? k;

/** Secrets are never printed here: only that the value differs. */
function show(key: string, v: unknown): string {
  if (isSecretKey(key)) return "•••••••• (hidden)";
  if (v === null || v === undefined || v === "") return "(empty)";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === "object" ? "…" : String(x))).join(", ") : "(none)";
  return String(v).slice(0, 80);
}

const serverValue = (c: SyncConflict, k: string): unknown => {
  const s = c.server as unknown as Record<string, unknown> | null;
  if (!s) return undefined;
  return k === "archived" ? Boolean(s.archivedAt) : s[k];
};

function describeOp(op: SyncOp): string {
  const retry = (op.attempts ?? 0) > 0 ? ` · retry ${op.attempts}` : "";
  switch (op.kind) {
    case "create": return `New entry “${op.body.label || "Untitled"}”${retry}`;
    case "update": return `Edit (${Object.keys(op.body).map(fieldLabel).join(", ") || "entry"})${retry}`;
    case "toggleCode": return `Backup code ${op.used ? "used" : "unused"}${retry}`;
    case "delete": return `Move to Trash${retry}`;
  }
}

export default function Sync({ onBack }: { onBack: () => void }) {
  const { syncStatus, queue, conflicts, retryNow, resolveConflictSafe, lastSyncedAt, syncing } = useVault();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const tone = { ok: c.ok, info: c.info, warn: c.warn, danger: c.danger }[syncStatus.tone];

  const resolve = async (cf: SyncConflict, choice: ConflictChoice) => {
    setBusy(cf.id);
    try {
      await resolveConflictSafe(cf.id, choice);
      toast.show(choice === "server" ? "Kept the other version" : choice === "mine" ? "Your version will be saved" : "Saved as a separate entry");
    } catch (e) {
      Alert.alert("Could not apply your choice", (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const confirmServer = (cf: SyncConflict) =>
    Alert.alert("Discard your change?", "The version from your other device is kept. Your edit on this device will be discarded.", [
      { text: "Cancel", style: "cancel" },
      { text: "Discard mine", style: "destructive", onPress: () => void resolve(cf, "server") },
    ]);

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}>
        <IconButton icon="chevron-back" onPress={onBack} label="Back" />
        <Text accessibilityRole="header" style={{ color: c.text, fontSize: 18, fontWeight: "800", flex: 1, textAlign: "center" }}>
          Sync status
        </Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 12 }}>
        <Card>
          <View accessible accessibilityLiveRegion="polite" style={{ flexDirection: "row", gap: 12, alignItems: "center" }}>
            <Ionicons name={syncStatus.state === "synced" ? "checkmark-circle" : syncStatus.state === "offline" ? "cloud-offline" : syncStatus.state === "conflict" ? "git-compare" : "sync"} size={28} color={tone} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{syncStatus.label}</Text>
              <Text style={{ color: c.muted, fontSize: 12, marginTop: 2 }}>{syncStatus.detail}</Text>
              {lastSyncedAt ? <Text style={{ color: c.faint, fontSize: 11, marginTop: 2 }}>Last full refresh {relTime(Date.now() - lastSyncedAt)}</Text> : null}
            </View>
          </View>
          <Button title={syncing ? "Syncing…" : "Sync now"} icon="sync" onPress={() => void retryNow()} loading={syncing} style={{ marginTop: 12 }} />
        </Card>

        {conflicts.length > 0 ? (
          <>
            <SectionTitle>Needs your decision</SectionTitle>
            <Banner icon="information-circle-outline" color={c.info} title="Nothing was overwritten" body="Both versions are still safe. Pick the one to keep for each entry." />
            {conflicts.map((cf) => (
              <Card key={cf.id}>
                <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>{cf.label}</Text>
                <Text style={{ color: c.muted, fontSize: 12, marginTop: 2 }}>
                  {cf.kind === "deleted"
                    ? "This entry was deleted on another device, but you edited it here."
                    : cf.kind === "rejected"
                      ? cf.message || "The server rejected this change."
                      : "Edited on this device and on another device."}
                </Text>
                <View style={{ marginTop: 10, gap: 8 }}>
                  {cf.fields.slice(0, 8).map((k) => (
                    <View key={k} style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: 8 }}>
                      <Text style={{ color: c.muted, fontSize: 11, fontWeight: "800" }}>{fieldLabel(k).toUpperCase()}</Text>
                      <Text style={{ color: c.text, fontSize: 13, marginTop: 2 }}>This device: {show(k, (cf.local as Record<string, unknown>)[k])}</Text>
                      {cf.server ? <Text style={{ color: c.text, fontSize: 13 }}>Other device: {show(k, serverValue(cf, k))}</Text> : null}
                    </View>
                  ))}
                </View>
                <View style={{ marginTop: 12, gap: 8 }}>
                  <Button title={cf.kind === "deleted" ? "Restore my version" : "Keep this device’s version"} icon="phone-portrait-outline" loading={busy === cf.id} onPress={() => void resolve(cf, "mine")} />
                  {cf.kind === "edit" ? <Button title="Keep the other version" variant="ghost" icon="cloud-outline" onPress={() => confirmServer(cf)} /> : <Button title="Discard my change" variant="ghost" onPress={() => confirmServer(cf)} />}
                  {cf.kind === "edit" ? <Button title="Keep both (save mine as a copy)" variant="ghost" icon="copy-outline" onPress={() => void resolve(cf, "both")} /> : null}
                </View>
              </Card>
            ))}
          </>
        ) : null}

        <SectionTitle>Waiting to send</SectionTitle>
        {queue.length === 0 ? (
          <Text style={{ color: c.muted, fontSize: 13 }}>Nothing is waiting. Everything on this device has been sent.</Text>
        ) : (
          <Card>
            {queue.map((op, i) => (
              <View key={op.id} style={{ paddingVertical: 8, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: c.border }}>
                <Text style={{ color: c.text, fontSize: 13, fontWeight: "700" }}>{describeOp(op)}</Text>
                {op.lastError ? <Text style={{ color: c.muted, fontSize: 11, marginTop: 2 }}>{op.lastError}</Text> : null}
              </View>
            ))}
          </Card>
        )}
        <Text style={{ color: c.faint, fontSize: 11 }}>
          Changes are stored encrypted on this device until they reach the server. If your session is ended from another device, unsent changes on this device are removed.
        </Text>
      </ScrollView>
      <Toast message={toast.msg} />
    </View>
  );
}
