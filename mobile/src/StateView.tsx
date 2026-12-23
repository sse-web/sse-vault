import React from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { c } from "./theme";
import { Button, type IconName } from "./ui";

export type StateKind = "loading" | "empty" | "error" | "offline";

/**
 * One consistent presentation for the four non-content states of a list screen.
 * Announced to screen readers (live region) so a blind user learns that loading finished or failed.
 */
export function StateView({
  kind,
  title,
  body,
  icon,
  actionLabel,
  onAction,
}: {
  kind: StateKind;
  title?: string;
  body?: string;
  icon?: IconName;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const preset: Record<StateKind, { icon: IconName; title: string; tint: string }> = {
    loading: { icon: "hourglass-outline", title: "Loading…", tint: c.faint },
    empty: { icon: "file-tray-outline", title: "Nothing here yet", tint: c.faint },
    error: { icon: "alert-circle-outline", title: "Something went wrong", tint: c.danger },
    offline: { icon: "cloud-offline-outline", title: "You’re offline", tint: c.warn },
  };
  const p = preset[kind];
  const heading = title ?? p.title;
  return (
    <View
      accessible
      accessibilityRole={kind === "error" ? "alert" : "summary"}
      accessibilityLiveRegion="polite"
      accessibilityLabel={[heading, body].filter(Boolean).join(". ")}
      style={{ alignItems: "center", padding: 32, gap: 8 }}
    >
      {kind === "loading" ? (
        <ActivityIndicator color={c.accent} size="large" />
      ) : (
        <Ionicons name={icon ?? p.icon} size={44} color={p.tint} />
      )}
      <Text style={{ color: c.text, fontSize: 17, fontWeight: "800", textAlign: "center", marginTop: 4 }} maxFontSizeMultiplier={1.6}>
        {heading}
      </Text>
      {body ? (
        <Text style={{ color: c.muted, fontSize: 13, lineHeight: 19, textAlign: "center" }} maxFontSizeMultiplier={1.6}>
          {body}
        </Text>
      ) : null}
      {onAction && actionLabel ? (
        <Button title={actionLabel} onPress={onAction} variant={kind === "error" ? "primary" : "ghost"} style={{ marginTop: 10, minWidth: 160 }} />
      ) : null}
    </View>
  );
}
