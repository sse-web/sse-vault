import React, { createContext, useContext, useEffect, useState } from "react";
import { Appearance } from "react-native";
import * as SecureStore from "expo-secure-store";
import { applyTheme, DEFAULT_THEME, type ThemePrefs } from "./theme";

const KEY = "sse_prefs_v2";
const BLUR_KEY = "sse_privacy_blur";
const SWIPE_KEY = "sse_swipe_v1";

export interface SwipePrefs {
  /** Master switch for swipe-to-archive / swipe-to-delete. */
  enabled: boolean;
  /** Swipe right to archive. */
  archive: boolean;
  /** Swipe left to move to Trash. */
  delete: boolean;
}

const DEFAULT_SWIPE: SwipePrefs = { enabled: true, archive: true, delete: true };

interface PrefsCtx {
  theme: ThemePrefs;
  /** Bumps whenever the theme changes so screens re-mount with fresh colours & radii. */
  themeVersion: number;
  setTheme: (patch: Partial<ThemePrefs>) => void;
  resetTheme: () => void;
  privacyBlur: boolean;
  setPrivacyBlur: (val: boolean) => void;
  swipe: SwipePrefs;
  setSwipe: (patch: Partial<SwipePrefs>) => void;
}

const Ctx = createContext<PrefsCtx>(null as unknown as PrefsCtx);
export const usePrefs = () => useContext(Ctx);

export function PrefsProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<ThemePrefs>(DEFAULT_THEME);
  const [privacyBlur, setPrivacyBlurState] = useState(false);
  const [swipe, setSwipeState] = useState<SwipePrefs>(DEFAULT_SWIPE);
  const [version, setVersion] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const raw =
          (await SecureStore.getItemAsync(KEY)) ||
          (await SecureStore.getItemAsync("sse_prefs"));
        if (raw) {
          const t = { ...DEFAULT_THEME, ...JSON.parse(raw) } as ThemePrefs;
          applyTheme(t);
          setThemeState(t);
        } else {
          applyTheme(DEFAULT_THEME);
        }
        const blurRaw = await SecureStore.getItemAsync(BLUR_KEY);
        if (blurRaw === "1") setPrivacyBlurState(true);
        // Isolated so a corrupt value can never reset the theme via the catch below.
        try {
          const swipeRaw = await SecureStore.getItemAsync(SWIPE_KEY);
          if (swipeRaw) {
            const sp = JSON.parse(swipeRaw) as Partial<SwipePrefs>;
            setSwipeState({
              enabled: sp.enabled !== false,
              archive: sp.archive !== false,
              delete: sp.delete !== false,
            });
          }
        } catch {
          /* keep defaults */
        }
      } catch {
        applyTheme(DEFAULT_THEME);
      }
      setReady(true);
    })();
  }, []);

  // Re-apply when Android system Dark/Light mode changes while in "Auto" mode
  useEffect(() => {
    const sub = Appearance.addChangeListener(() => {
      if (theme.mode === "system") {
        applyTheme(theme);
        setVersion((v) => v + 1);
      }
    });
    return () => sub.remove();
  }, [theme]);

  const setTheme = (patch: Partial<ThemePrefs>) => {
    const next = { ...theme, ...patch };
    applyTheme(next);
    setThemeState(next);
    setVersion((v) => v + 1);
    SecureStore.setItemAsync(KEY, JSON.stringify(next)).catch(() => {});
  };

  const resetTheme = () => {
    applyTheme(DEFAULT_THEME);
    setThemeState(DEFAULT_THEME);
    setVersion((v) => v + 1);
    SecureStore.setItemAsync(KEY, JSON.stringify(DEFAULT_THEME)).catch(() => {});
  };

  const setPrivacyBlur = (val: boolean) => {
    setPrivacyBlurState(val);
    SecureStore.setItemAsync(BLUR_KEY, val ? "1" : "0").catch(() => {});
  };

  // Swipe prefs deliberately do NOT bump themeVersion: changing them must not remount screens.
  const setSwipe = (patch: Partial<SwipePrefs>) => {
    const next = { ...swipe, ...patch };
    setSwipeState(next);
    SecureStore.setItemAsync(SWIPE_KEY, JSON.stringify(next)).catch(() => {});
  };

  if (!ready) return null;
  return (
    <Ctx.Provider
      value={{
        theme,
        themeVersion: version,
        setTheme,
        resetTheme,
        privacyBlur,
        setPrivacyBlur,
        swipe,
        setSwipe,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}
