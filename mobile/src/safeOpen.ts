import { Alert, Linking } from "react-native";
import { NO_SIGNALS_NOTE, analyzeUrl } from "./lib/url-safety";

/**
 * Opens a saved website after a local, privacy-preserving address check.
 * Clean addresses open immediately; flagged ones show the reasons first.
 * Nothing is sent to any server, and a clean result is never called "safe".
 */
export function openSavedUrl(url: string, opts: { label?: string; knownDomains?: string[] } = {}) {
  const a = analyzeUrl(url, { label: opts.label, knownDomains: opts.knownDomains });
  if (a.level === "none") {
    Linking.openURL(url).catch(() => {});
    return;
  }
  const reasons = a.signals
    .slice(0, 4)
    .map((s) => `• ${s.title}: ${s.explanation}`)
    .join("\n\n");
  const body = `${a.host ?? url}\n\n${reasons}\n\nThese are automatic checks on the address only. They can be wrong, and they cannot confirm that a site is safe.`;
  Alert.alert(
    a.blocked ? "This link cannot be opened" : "Check this address first",
    body,
    a.blocked
      ? [{ text: "OK", style: "cancel" }]
      : [
          { text: "Go back", style: "cancel" },
          { text: "Open anyway", style: "destructive", onPress: () => Linking.openURL(url).catch(() => {}) },
        ]
  );
}

export { NO_SIGNALS_NOTE };
