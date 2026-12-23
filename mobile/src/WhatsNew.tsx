import React, { useCallback, useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as SecureStore from "expo-secure-store";
import { CHANGELOG, LATEST_VERSION } from "./changelog.generated";
import { c, radius } from "./theme";

const K_SEEN = "sse_seen_version";

/** **bold** and `code` inside a changelog bullet. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return (
    <Text style={{ color: c.muted, fontSize: 13, lineHeight: 19, flex: 1 }}>
      {parts.map((p, i) => {
        if (p.startsWith("**") && p.endsWith("**")) {
          return (
            <Text key={i} style={{ color: c.text, fontWeight: "800" }}>
              {p.slice(2, -2)}
            </Text>
          );
        }
        if (p.startsWith("`") && p.endsWith("`")) {
          return (
            <Text key={i} style={{ color: c.accentLabel, fontFamily: "monospace" }}>
              {p.slice(1, -1)}
            </Text>
          );
        }
        return <Text key={i}>{p}</Text>;
      })}
    </Text>
  );
}

/**
 * Shows "What's new" once after each update. Returns [visible, close].
 * Only runs when `enabled` (i.e. after the vault is unlocked).
 */
export function useWhatsNewAutoOpen(enabled: boolean) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    (async () => {
      const seen = await SecureStore.getItemAsync(K_SEEN).catch(() => null);
      if (alive && seen !== LATEST_VERSION) setVisible(true);
    })();
    return () => {
      alive = false;
    };
  }, [enabled]);

  const close = useCallback(() => {
    setVisible(false);
    void SecureStore.setItemAsync(K_SEEN, LATEST_VERSION).catch(() => {});
  }, []);

  return [visible, close] as const;
}

export function WhatsNewModal({
  visible,
  onClose,
  startWithHistory = false,
}: {
  visible: boolean;
  onClose: () => void;
  startWithHistory?: boolean;
}) {
  const [showAll, setShowAll] = useState(startWithHistory);
  useEffect(() => {
    if (visible) setShowAll(startWithHistory);
  }, [visible, startWithHistory]);

  const entries = showAll ? CHANGELOG : CHANGELOG.slice(0, 1);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.62)",
          justifyContent: "center",
          padding: 18,
        }}
      >
        <View
          style={{
            backgroundColor: c.solid,
            borderWidth: 1,
            borderColor: c.borderStrong,
            borderRadius: radius.xl + 6,
            maxHeight: "86%",
            overflow: "hidden",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 18, paddingBottom: 12 }}>
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 14,
                backgroundColor: c.accentSoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Ionicons name="sparkles" size={20} color={c.accentLabel} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: c.text, fontSize: 19, fontWeight: "900" }}>What's new</Text>
              <Text style={{ color: c.faint, fontSize: 12 }}>SSE Vault {LATEST_VERSION}</Text>
            </View>
            <Pressable onPress={onClose} hitSlop={10} accessibilityLabel="Close">
              <Ionicons name="close" size={22} color={c.muted} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 8 }}>
            {entries.map((entry) => (
              <View key={entry.version} style={{ marginBottom: 18 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                  <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>Version {entry.version}</Text>
                  {entry.date ? <Text style={{ color: c.faint, fontSize: 11 }}>{entry.date}</Text> : null}
                </View>
                {entry.summary ? (
                  <Text style={{ color: c.muted, fontSize: 13, marginTop: 4, lineHeight: 19 }}>{entry.summary}</Text>
                ) : null}
                {entry.sections.map((sec) => (
                  <View key={sec.title} style={{ marginTop: 12 }}>
                    <Text
                      style={{
                        color: c.accentLabel,
                        fontSize: 10,
                        fontWeight: "900",
                        letterSpacing: 1,
                        textTransform: "uppercase",
                        marginBottom: 6,
                      }}
                    >
                      {sec.title}
                    </Text>
                    {sec.items.map((it, i) => (
                      <View key={i} style={{ flexDirection: "row", gap: 9, marginBottom: 6 }}>
                        <View
                          style={{
                            width: 5,
                            height: 5,
                            borderRadius: 3,
                            backgroundColor: c.accent,
                            marginTop: 7,
                          }}
                        />
                        <Inline text={it} />
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            ))}
          </ScrollView>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              padding: 14,
              borderTopWidth: 1,
              borderTopColor: c.border,
            }}
          >
            {CHANGELOG.length > 1 ? (
              <Pressable onPress={() => setShowAll((v) => !v)} hitSlop={8}>
                <Text style={{ color: c.muted, fontSize: 13, fontWeight: "700" }}>
                  {showAll ? "Show latest only" : "Previous versions"}
                </Text>
              </Pressable>
            ) : (
              <View />
            )}
            <Pressable
              onPress={onClose}
              style={{ backgroundColor: c.accent, borderRadius: 999, paddingHorizontal: 22, paddingVertical: 10 }}
            >
              <Text style={{ color: c.accentText, fontWeight: "900", fontSize: 13 }}>Got it</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}
