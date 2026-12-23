import type { DesktopConfig } from "./types";

export const DEFAULT_CONFIG: DesktopConfig = {
  theme: "system",
  autoLockMinutes: 5,
  lockOnSleep: true,
  lockOnMinimize: false,
  clipboardClearSeconds: 30,
  stepUpMinutes: 5,
  minimizeToTray: true,
  startMinimized: false,
  launchAtLogin: false,
  hideFromScreenCapture: true,
  globalShortcutEnabled: false,
  checkUpdates: true,
};

/** Hard limits. There is deliberately no "never lock" and no "never clear the clipboard". */
export const LIMITS = {
  autoLockMinutes: { min: 1, max: 240 },
  clipboardClearSeconds: { min: 5, max: 300 },
  stepUpMinutes: { min: 1, max: 30 },
} as const;

const THEMES = new Set(["system", "dark", "light"]);

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * Turns anything read from disk (or sent by the renderer) into a valid config.
 * Unknown keys are dropped, wrong types fall back to the default, numbers are clamped.
 */
export function sanitizeConfig(raw: unknown): DesktopConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG;
  return {
    theme: typeof r.theme === "string" && THEMES.has(r.theme) ? (r.theme as DesktopConfig["theme"]) : d.theme,
    autoLockMinutes: clampInt(r.autoLockMinutes, LIMITS.autoLockMinutes.min, LIMITS.autoLockMinutes.max, d.autoLockMinutes),
    lockOnSleep: bool(r.lockOnSleep, d.lockOnSleep),
    lockOnMinimize: bool(r.lockOnMinimize, d.lockOnMinimize),
    clipboardClearSeconds: clampInt(r.clipboardClearSeconds, LIMITS.clipboardClearSeconds.min, LIMITS.clipboardClearSeconds.max, d.clipboardClearSeconds),
    stepUpMinutes: clampInt(r.stepUpMinutes, LIMITS.stepUpMinutes.min, LIMITS.stepUpMinutes.max, d.stepUpMinutes),
    minimizeToTray: bool(r.minimizeToTray, d.minimizeToTray),
    startMinimized: bool(r.startMinimized, d.startMinimized),
    launchAtLogin: bool(r.launchAtLogin, d.launchAtLogin),
    hideFromScreenCapture: bool(r.hideFromScreenCapture, d.hideFromScreenCapture),
    globalShortcutEnabled: bool(r.globalShortcutEnabled, d.globalShortcutEnabled),
    checkUpdates: bool(r.checkUpdates, d.checkUpdates),
  };
}

export function mergeConfig(current: DesktopConfig, patch: unknown): DesktopConfig {
  const p = patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {};
  return sanitizeConfig({ ...current, ...p });
}

/** Settings that weaken protection. Changing them in a weaker direction requires a recent PIN confirmation. */
export function isWeakening(before: DesktopConfig, after: DesktopConfig): boolean {
  return (
    after.autoLockMinutes > before.autoLockMinutes ||
    after.clipboardClearSeconds > before.clipboardClearSeconds ||
    (before.lockOnSleep && !after.lockOnSleep) ||
    (before.hideFromScreenCapture && !after.hideFromScreenCapture) ||
    after.stepUpMinutes > before.stepUpMinutes
  );
}
