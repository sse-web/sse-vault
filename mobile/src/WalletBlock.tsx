import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, View } from "react-native";
import { api } from "./api";
import { useReauth } from "./reauth";
import { Inset } from "./ui";
import { c } from "./theme";
import { WALLET_SPECS, type WalletDetails } from "./lib/wallet";
import type { VaultItem } from "./types";

const AUTO_HIDE_MS = 30_000;

/**
 * Wallet record: masked summary by default; real values only after PIN
 * re-authentication, kept in memory, hidden again after 30 seconds.
 */
export function WalletBlock({
  item,
  copy,
  privacyBlur,
}: {
  item: VaultItem;
  copy: (v: string | null, what: string) => Promise<void> | void;
  privacyBlur: boolean;
}) {
  const { requestReauth } = useReauth();
  const kind = item.walletKind ?? "card";
  const spec = WALLET_SPECS[kind];
  const [revealed, setRevealed] = useState<WalletDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setRevealed(null);
  };
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  useEffect(() => { hide(); }, [item.id, item.updatedAt]);

  const reveal = async () => {
    // An older server (or unmasked payload) already sent the values.
    if (item.walletDetails && !item.walletMasked) {
      setRevealed(item.walletDetails);
    } else if (item.cardDetails && !item.walletMasked) {
      setRevealed(Object.fromEntries(Object.entries(item.cardDetails).filter(([, v]) => typeof v === "string" && v)) as WalletDetails);
    } else {
      setBusy(true);
      try {
        const token = await requestReauth("Confirm your PIN to reveal this wallet record.");
        if (!token) return;
        const r = await api.revealWallet(item.id, token);
        setRevealed(r.walletDetails);
      } catch (e) {
        Alert.alert("Could not reveal", (e as Error).message);
        return;
      } finally {
        setBusy(false);
      }
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(hide, AUTO_HIDE_MS);
  };

  const summary = item.walletSummary;

  return (
    <Inset style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: c.accentLabel, fontSize: 10, fontWeight: "800", letterSpacing: 0.7 }}>{spec.label.toUpperCase()}</Text>
        <Pressable
          onPress={revealed ? hide : reveal}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={revealed ? "Hide wallet details" : "Reveal wallet details with your PIN"}
          style={{ minHeight: 44, minWidth: 44, alignItems: "flex-end", justifyContent: "center" }}
        >
          {busy ? <ActivityIndicator color={c.accent} /> : <Text style={{ color: c.muted, fontSize: 12, fontWeight: "700" }}>{revealed ? "Hide" : "Reveal"}</Text>}
        </Pressable>
      </View>

      {!revealed ? (
        <View>
          <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>
            {privacyBlur ? "••••••••" : summary?.title ?? spec.label}
          </Text>
          <Text style={{ color: c.muted, fontSize: 12 }}>{summary?.subtitle ?? "Details hidden"}</Text>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          {spec.fields
            .filter((f) => revealed[f.key])
            .map((f) => (
              <Pressable
                key={f.key}
                onPress={() => copy(revealed[f.key], f.label)}
                accessibilityRole="button"
                accessibilityLabel={`Copy ${f.label}`}
                style={{ minHeight: 44, justifyContent: "center" }}
              >
                <Text style={{ color: c.muted, fontSize: 10, fontWeight: "700" }}>{f.label.toUpperCase()}</Text>
                <Text style={{ color: c.text, fontSize: 14, fontFamily: "monospace" }}>{privacyBlur ? "••••••••" : revealed[f.key]}</Text>
              </Pressable>
            ))}
          <Text style={{ color: c.faint, fontSize: 10 }}>Tap a value to copy. Hides again in 30 seconds.</Text>
        </View>
      )}
    </Inset>
  );
}
