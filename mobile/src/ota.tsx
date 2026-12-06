import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Updates from "expo-updates";
import { useAuth } from "./auth";
import { c } from "./theme";

/**
 * Over-the-air (OTA) JS updates via expo-updates.
 *
 * - Only active in APKs built with OTA enabled (see mobile/UPDATE_SYSTEM.md);
 *   in every other case `stage` stays "off" and nothing here does anything.
 * - Checks at launch and when the app returns to the foreground (at most every 10 min),
 *   downloads silently, then shows a "Restart to apply" banner.
 * - The downloaded update is applied automatically the next time the vault locks,
 *   so it never interrupts you while you are working.
 */
export type OtaStage = "off" | "idle" | "checking" | "downloading" | "ready" | "error";

interface OtaCtx {
  stage: OtaStage;
  error: string | null;
  /** manual = from the Settings button (ignores the throttle) */
  check: (manual?: boolean) => Promise<"ready" | "none" | "off" | "error">;
  apply: () => Promise<void>;
  info: { updateId: string | null; runtimeVersion: string | null; channel: string | null; embedded: boolean };
}

const Ctx = createContext<OtaCtx>({
  stage: "off",
  error: null,
  check: async () => "off",
  apply: async () => {},
  info: { updateId: null, runtimeVersion: null, channel: null, embedded: true },
});

export const useOta = () => useContext(Ctx);

const MIN_GAP_MS = 10 * 60 * 1000;

export function OtaProvider({ children }: { children: React.ReactNode }) {
  const { phase } = useAuth();
  const enabled = Updates.isEnabled;
  const [stage, setStage] = useState<OtaStage>(enabled ? "idle" : "off");
  const [error, setError] = useState<string | null>(null);
  const lastCheck = useRef(0);
  const busy = useRef(false);

  const check = useCallback(
    async (manual = false): Promise<"ready" | "none" | "off" | "error"> => {
      if (!enabled) return "off";
      if (busy.current) return "none";
      if (!manual && Date.now() - lastCheck.current < MIN_GAP_MS) return "none";
      busy.current = true;
      lastCheck.current = Date.now();
      setError(null);
      try {
        setStage("checking");
        const res = await Updates.checkForUpdateAsync();
        if (!res.isAvailable) {
          setStage("idle");
          return "none";
        }
        setStage("downloading");
        const fetched = await Updates.fetchUpdateAsync();
        if (fetched.isNew) {
          setStage("ready");
          return "ready";
        }
        setStage("idle");
        return "none";
      } catch (e) {
        setError((e as Error).message || "Could not check for updates.");
        setStage("error");
        return "error";
      } finally {
        busy.current = false;
      }
    },
    [enabled]
  );

  const apply = useCallback(async () => {
    if (!enabled) return;
    try {
      await Updates.reloadAsync();
    } catch (e) {
      setError((e as Error).message);
      setStage("error");
    }
  }, [enabled]);

  // Launch + foreground checks
  useEffect(() => {
    if (!enabled) return;
    void check(false);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void check(false);
    });
    return () => sub.remove();
  }, [enabled, check]);

  // Safe moment to apply: the vault just locked (nothing to lose).
  useEffect(() => {
    if (stage === "ready" && phase === "locked") void apply();
  }, [stage, phase, apply]);

  const info = {
    updateId: enabled ? Updates.updateId ?? null : null,
    runtimeVersion: enabled ? Updates.runtimeVersion ?? null : null,
    channel: enabled ? Updates.channel ?? null : null,
    embedded: enabled ? Updates.isEmbeddedLaunch : true,
  };

  return <Ctx.Provider value={{ stage, error, check, apply, info }}>{children}</Ctx.Provider>;
}

/** Small banner shown when an OTA update has been downloaded. */
export function OtaBanner() {
  const { stage, apply } = useOta();
  if (stage !== "ready") return null;
  return (
    <Pressable
      onPress={() => void apply()}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        marginHorizontal: 12,
        marginTop: 8,
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 999,
        backgroundColor: c.accentSoft,
        borderWidth: 1,
        borderColor: c.accentBorder,
      }}
    >
      <Ionicons name="sparkles" size={16} color={c.accentLabel} />
      <View style={{ flex: 1 }}>
        <Text style={{ color: c.text, fontSize: 12, fontWeight: "800" }}>Update downloaded</Text>
        <Text style={{ color: c.muted, fontSize: 11 }}>Tap to restart and apply it now</Text>
      </View>
      <Ionicons name="refresh" size={16} color={c.accentLabel} />
    </Pressable>
  );
}
