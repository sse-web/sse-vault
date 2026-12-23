import React, { createContext, useCallback, useContext, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, Text, TextInput, View } from "react-native";
import { api } from "./api";
import { Button } from "./ui";
import { c, radius } from "./theme";

type Prompt = { reason: string; resolve: (token: string | null) => void } | null;

const Ctx = createContext<{ requestReauth: (reason: string) => Promise<string | null> }>({
  requestReauth: async () => null,
});

export const useReauth = () => useContext(Ctx);

/**
 * Asks for the Vault PIN before revealing or changing sensitive wallet data.
 * The token is kept in memory only (never persisted) and reused for ~4.5 minutes.
 */
export function ReauthProvider({ children }: { children: React.ReactNode }) {
  const [prompt, setPrompt] = useState<Prompt>(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cache = useRef<{ token: string; exp: number } | null>(null);

  const requestReauth = useCallback((reason: string) => {
    if (cache.current && cache.current.exp > Date.now()) return Promise.resolve(cache.current.token);
    return new Promise<string | null>((resolve) => {
      setPin("");
      setError(null);
      setPrompt({ reason, resolve });
    });
  }, []);

  const finish = (token: string | null) => {
    if (token) cache.current = { token, exp: Date.now() + 4.5 * 60 * 1000 };
    prompt?.resolve(token);
    setPrompt(null);
    setPin("");
  };

  const submit = async () => {
    if (pin.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.reauth(pin);
      finish(r.reauthToken);
    } catch (e) {
      setError((e as Error).message);
      setPin("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Ctx.Provider value={{ requestReauth }}>
      {children}
      <Modal visible={prompt !== null} transparent animationType="fade" onRequestClose={() => finish(null)}>
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "center", padding: 24 }}>
          <View style={{ backgroundColor: c.card, borderRadius: radius.lg, padding: 20, gap: 12, borderWidth: 1, borderColor: c.border }}>
            <Text accessibilityRole="header" style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>
              Confirm your Vault PIN
            </Text>
            <Text style={{ color: c.muted, fontSize: 12 }}>{prompt?.reason}</Text>
            <TextInput
              value={pin}
              onChangeText={(t) => setPin(t.replace(/\D/g, "").slice(0, 6))}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={6}
              autoFocus
              accessibilityLabel="Vault PIN"
              placeholder="6-digit PIN"
              placeholderTextColor={c.faint}
              onSubmitEditing={submit}
              style={{
                color: c.text,
                backgroundColor: c.card2,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: c.border,
                textAlign: "center",
                fontSize: 22,
                letterSpacing: 8,
                paddingVertical: 12,
              }}
            />
            {error ? <Text style={{ color: c.danger, fontSize: 12 }}>{error}</Text> : null}
            {busy ? <ActivityIndicator color={c.accent} /> : null}
            <Button title="Confirm" onPress={submit} disabled={pin.length !== 6 || busy} />
            <Pressable onPress={() => finish(null)} accessibilityRole="button" style={{ alignItems: "center", padding: 10 }}>
              <Text style={{ color: c.muted, fontWeight: "700" }}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </Ctx.Provider>
  );
}
