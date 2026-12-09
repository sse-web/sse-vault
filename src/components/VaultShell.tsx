"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Archive,
  CheckCircle2,
  Download,
  Trash2,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Lock,
  LogIn,
  Bell,
  Link2,
  Monitor,
  LogOut,
  Moon,
  Plus,
  Scale,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  Sun,
  Undo2,
  X,
} from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { VaultItemModal } from "@/components/VaultItemModal";
import { VaultImportExportModal } from "@/components/VaultImportExportModal";
import { VaultPinGate } from "@/components/VaultPinGate";
import { SpotlightModal } from "@/components/SpotlightModal";
import { AndroidAppBanner } from "@/components/AndroidAppBanner";
import { FloatingNav } from "@/components/FloatingNav";
import { WhatsNewModal, useWhatsNewAutoOpen } from "@/components/WhatsNew";
import { ThemeCustomizer } from "@/components/ThemeCustomizer";
import {
  DEFAULT_THEME_STATE,
  ThemeState,
  applyThemeToDocument,
  loadSavedTheme,
  saveThemeState,
} from "@/lib/theme-config";

const ACCOUNTS_URL = (
  process.env.NEXT_PUBLIC_SSE_ACCOUNTS_URL || "https://sse-account.vercel.app"
).replace(/\/+$/, "");

export function VaultShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    user,
    authLoading,
    isVaultUnlocked,
    lockVault,
    privacyBlur,
    setPrivacyBlur,
    clipboardCountdown,
    lockedCount,
    recoveredCount,
    setSpotlightOpen,
    modal,
    openAddModal,
    importExportModal,
    clearUser,
    toast,
    snack,
    dismissSnack,
  } = useVault();
  const [whatsNewOpen, setWhatsNewOpen] = useWhatsNewAutoOpen(isVaultUnlocked);

  const [theme, setTheme] = useState<ThemeState>(DEFAULT_THEME_STATE);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  useEffect(() => {
    const initial = loadSavedTheme();
    setTheme(initial);
    applyThemeToDocument(initial);

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    function onSystemChange() {
      const latest = loadSavedTheme();
      if (latest.mode === "system") applyThemeToDocument(latest);
    }
    media.addEventListener("change", onSystemChange);
    return () => media.removeEventListener("change", onSystemChange);
  }, []);

  useEffect(() => {
    setUserMenuOpen(false);
  }, [pathname]);

  function updateTheme(next: ThemeState) {
    setTheme(next);
    saveThemeState(next);
    applyThemeToDocument(next);
  }

  function quickToggleMode() {
    const prefersDark =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    const effectiveDark =
      theme.mode === "dark" || (theme.mode === "system" && prefersDark);
    updateTheme({ ...theme, mode: effectiveDark ? "light" : "dark" });
  }

  async function handleSignOut() {
    setUserMenuOpen(false);
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      }).catch(() => {});
    } finally {
      clearUser();
      window.location.assign("/");
    }
  }

  const isVaultRoute =
    (pathname === "/vault" || pathname.startsWith("/vault/")) &&
    !pathname.startsWith("/vault/reset-pin");
  const mustShowPinGate = Boolean(
    !authLoading && user && isVaultRoute && !isVaultUnlocked
  );

  const currentLockedDomain = (() => {
    if (!pathname.startsWith("/vault/")) return null;
    const seg = pathname.slice("/vault/".length).split("/")[0];
    if (
      !seg ||
      seg === "authenticator" ||
      seg === "health" ||
      seg === "settings" ||
      seg === "trash" ||
      seg === "archive"
    ) {
      return null;
    }
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  })();

  const hasKeyAlert = lockedCount > 0 || recoveredCount > 0;

  return (
    <div className="flex min-h-screen w-full flex-col overflow-x-clip">
      {/* Rock-Solid Fixed Sticky Header (never scrolls away on Mobile or Desktop!) */}
      <header className="vault-header vault-app-header">
        <div className="mx-auto flex h-full max-w-6xl items-center justify-between gap-2 px-3 sm:gap-3 sm:px-6">
          {/* Brand */}
          <Link
            href={user ? "/vault" : "/"}
            className="flex min-w-0 items-center gap-2 sm:gap-2.5"
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-amber-400 to-amber-600 text-zinc-950 shadow-md shadow-amber-500/25 sm:h-9 sm:w-9">
              <KeyRound className="h-4 w-4 sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0 leading-tight">
              <div className="vault-text-primary flex items-center gap-1.5 text-sm font-black tracking-tight">
                <span className="truncate">SSE Vault</span>
                <span className="hidden rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-amber-500 sm:inline">
                  PIN + AES
                </span>
              </div>
              <div className="vault-text-muted hidden text-[10px] font-medium min-[380px]:block">
                Passwords · TOTP · Keys
              </div>
            </div>
          </Link>

          {/* Right Action Controls */}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {isVaultUnlocked && (
              <>
                <button
                  type="button"
                  onClick={() => setSpotlightOpen(true)}
                  title="Search Vault (Ctrl+K)"
                  className="vault-inset vault-text-muted inline-flex items-center gap-2 rounded-xl p-2 text-xs font-medium transition hover:border-amber-500/50 hover:text-amber-500 sm:px-3"
                >
                  <Search className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  <span className="hidden lg:inline">Search...</span>
                  <kbd className="vault-card hidden rounded px-1.5 py-0.5 font-mono text-[10px] lg:inline">
                    ⌘K
                  </kbd>
                </button>

                <button
                  type="button"
                  onClick={() => setPrivacyBlur((v) => !v)}
                  title={privacyBlur ? "Unblur Secrets" : "Privacy Blur"}
                  className={`hidden rounded-xl border p-2 transition min-[400px]:inline-flex ${
                    privacyBlur
                      ? "border-amber-500 bg-amber-500/15 text-amber-500"
                      : "vault-inset vault-text-muted hover:text-amber-500"
                  }`}
                >
                  {privacyBlur ? (
                    <Eye className="h-4 w-4" />
                  ) : (
                    <EyeOff className="h-4 w-4" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={lockVault}
                  title="Lock Vault Now (Require 6-Digit PIN)"
                  className="vault-inset vault-text-muted rounded-xl p-2 transition hover:border-rose-500/50 hover:text-rose-500"
                >
                  <Lock className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  onClick={() => openAddModal(currentLockedDomain)}
                  className="hidden items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-extrabold text-zinc-950 shadow-sm transition hover:bg-amber-400 sm:inline-flex"
                >
                  <Plus className="h-4 w-4" />
                  New Entry
                </button>
              </>
            )}


            <Link
              href="/apk"
              title="Download SSE Vault Android APK"
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-extrabold transition ${
                pathname === "/apk"
                  ? "border-amber-500 bg-amber-500/15 text-amber-500"
                  : "vault-inset vault-text-secondary hover:border-amber-500/60 hover:text-amber-500"
              }`}
            >
              <Download className="h-3.5 w-3.5 text-amber-500" />
              <span className="hidden sm:inline">APK</span>
            </Link>

            {/* Full Multi-Color Vault Theme Customizer */}
            <ThemeCustomizer theme={theme} onChange={updateTheme} />

            {/* Quick Light / Dark Mode Switch */}
            <button
              type="button"
              onClick={quickToggleMode}
              aria-label="Toggle Light/Dark Mode"
              className="vault-inset vault-text-secondary hidden rounded-xl p-2 transition hover:border-amber-500/50 min-[360px]:inline-flex"
            >
              {theme.mode === "light" ? (
                <Moon className="h-4 w-4 text-amber-500" />
              ) : (
                <Sun className="h-4 w-4 text-amber-400" />
              )}
            </button>

            {authLoading ? (
              <div className="h-8 w-8 animate-pulse rounded-full bg-zinc-500/20 sm:h-9 sm:w-9" />
            ) : user ? (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setUserMenuOpen((v) => !v)}
                  className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-full border-2 border-amber-500/50 bg-amber-500/15 text-xs font-extrabold text-amber-500 sm:h-9 sm:w-9"
                >
                  {user.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={user.image}
                      alt={user.name}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    user.name.slice(0, 2).toUpperCase()
                  )}
                </button>

                {userMenuOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setUserMenuOpen(false)}
                    />
                    <div className="animate-vault-modal vault-card absolute right-0 top-11 z-50 w-60 rounded-2xl p-2 shadow-2xl">
                      <div className="vault-divider border-b px-3 py-2.5">
                        <div className="vault-text-primary truncate text-xs font-bold">
                          {user.name}
                        </div>
                        <div className="vault-text-muted truncate text-[11px]">
                          {user.email}
                        </div>
                      </div>
                      <div className="mt-1 space-y-0.5">
                        {isVaultUnlocked && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setPrivacyBlur((v) => !v);
                                setUserMenuOpen(false);
                              }}
                              className="vault-text-secondary flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10 min-[400px]:hidden"
                            >
                              {privacyBlur ? (
                                <Eye className="h-3.5 w-3.5 text-amber-500" />
                              ) : (
                                <EyeOff className="h-3.5 w-3.5" />
                              )}
                              {privacyBlur ? "Unblur Secrets" : "Privacy Blur"}
                            </button>
                            <Link
                              href="/vault/settings"
                              className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10"
                            >
                              <Settings className="h-3.5 w-3.5" />
                              Vault Settings &amp; PIN
                            </Link>
                            <Link
                              href="/vault/devices"
                              onClick={() => setUserMenuOpen(false)}
                              className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10"
                            >
                              <Monitor className="h-3.5 w-3.5" />
                              Devices &amp; Sessions
                            </Link>
                            <Link
                              href="/vault/notifications"
                              onClick={() => setUserMenuOpen(false)}
                              className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10"
                            >
                              <Bell className="h-3.5 w-3.5" />
                              Security Notifications
                            </Link>
                            <Link
                              href="/vault/shares"
                              onClick={() => setUserMenuOpen(false)}
                              className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10"
                            >
                              <Link2 className="h-3.5 w-3.5" />
                              Shared Links
                            </Link>
                            <button
                              type="button"
                              onClick={() => {
                                setUserMenuOpen(false);
                                lockVault();
                              }}
                              className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/10"
                            >
                              <Lock className="h-3.5 w-3.5" />
                              Lock Vault Now
                            </button>
                          </>
                        )}
                        <Link
                          href="/vault/archive"
                          className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold hover:bg-amber-500/10"
                        >
                          <Archive className="h-3.5 w-3.5 text-amber-500" />
                          Archive
                        </Link>
                        <button
                          type="button"
                          onClick={() => {
                            setUserMenuOpen(false);
                            setWhatsNewOpen(true);
                          }}
                          className="vault-text-secondary flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold hover:bg-amber-500/10"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                          What&apos;s new
                        </button>
                        <Link
                          href="/vault/trash"
                          className="vault-text-secondary flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold hover:bg-amber-500/10"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                          Trash Bin (30-day)
                        </Link>
                        <Link
                          href="/apk"
                          className="vault-text-secondary flex items-center justify-between rounded-xl px-3 py-2 text-xs font-semibold hover:bg-amber-500/10"
                        >
                          <span className="flex items-center gap-2">
                            <Smartphone className="h-3.5 w-3.5 text-amber-500" />
                            Android APK App
                          </span>
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold text-amber-500">
                            APK
                          </span>
                        </Link>
                        <a
                          href={`${ACCOUNTS_URL}/account`}
                          target="_blank"
                          rel="noreferrer"
                          className="vault-text-secondary flex items-center justify-between rounded-xl px-3 py-2 text-xs font-medium hover:bg-amber-500/10"
                        >
                          <span>SSE Accounts Profile</span>
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                        <div className="vault-divider my-1 border-t" />
                        <Link
                          href="/privacy"
                          className="vault-text-muted flex items-center gap-2 rounded-xl px-3 py-1.5 text-[11px] font-medium hover:bg-amber-500/10"
                        >
                          <Scale className="h-3.5 w-3.5" />
                          Privacy Policy
                        </Link>
                        <Link
                          href="/terms"
                          className="vault-text-muted flex items-center gap-2 rounded-xl px-3 py-1.5 text-[11px] font-medium hover:bg-amber-500/10"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          Terms of Service
                        </Link>
                        <div className="vault-divider my-1 border-t" />
                        <button
                          type="button"
                          onClick={handleSignOut}
                          className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold text-rose-500 hover:bg-rose-500/10"
                        >
                          <LogOut className="h-3.5 w-3.5" />
                          Sign Out of Vault
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <Link
                href="/sign-in"
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-extrabold text-zinc-950 hover:bg-amber-400"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign In
              </Link>
            )}
          </div>
        </div>
      </header>

      {/* Content Wrapper offset cleanly below the Fixed Header */}
      <div className="vault-shell-body flex flex-1 flex-col">
        <AndroidAppBanner />

        {/* Main Content — Strictly blocked behind 6-Digit PIN Gate on ALL /vault/* routes! */}
        <main className="vault-main-content mx-auto w-full max-w-6xl flex-1 min-w-0 px-3.5 pb-24 pt-5 sm:px-6 sm:pt-7 md:pb-10">
          {mustShowPinGate ? (
            <VaultPinGate />
          ) : (
            // Re-keyed per route so every page change plays a short enter animation.
            <div key={pathname} className="vault-page-enter">
              {children}
            </div>
          )}
        </main>
      </div>

      {/* Footer */}
      <footer className="vault-divider hidden border-t pb-28 pt-5 md:block">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 text-xs">
          <span className="vault-text-muted">
            © {new Date().getFullYear()} SSE Vault · Protected by 6-Digit PIN &amp;
            AES-256-GCM
          </span>
          <div className="flex items-center gap-4">
            <Link
              href="/apk"
              className="font-bold text-amber-500 hover:underline"
            >
              Android APK
            </Link>
            <Link
              href="/privacy"
              className="vault-text-muted font-medium hover:text-amber-500"
            >
              Privacy Policy
            </Link>
            <Link
              href="/terms"
              className="vault-text-muted font-medium hover:text-amber-500"
            >
              Terms of Service
            </Link>
            <a
              href={ACCOUNTS_URL}
              target="_blank"
              rel="noreferrer"
              className="vault-text-muted inline-flex items-center gap-1 font-medium hover:text-amber-500"
            >
              SSE Accounts
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      </footer>

      <WhatsNewModal open={whatsNewOpen} onClose={() => setWhatsNewOpen(false)} />

      {/* Floating navigation pill (mobile + desktop) */}
      {isVaultUnlocked && (
        <FloatingNav
          onAdd={() => openAddModal(currentLockedDomain)}
          hasKeyAlert={hasKeyAlert}
        />
      )}

      {/* Toast, Undo snackbar & Clipboard Auto-Clear (sit above the floating nav) */}
      {(toast || snack || clipboardCountdown > 0) && (
        <div
          className="pointer-events-none fixed left-1/2 z-[70] flex w-full max-w-sm -translate-x-1/2 flex-col items-center gap-1.5 px-4"
          style={{ bottom: "calc(6.25rem + env(safe-area-inset-bottom, 0px))" }}
        >
          {snack && (
            <div className="animate-vault-modal vault-card pointer-events-auto flex w-full items-center gap-2 rounded-full py-1.5 pl-4 pr-1.5 text-xs font-bold shadow-2xl">
              <span className="vault-text-primary min-w-0 flex-1 truncate">
                {snack.message}
              </span>
              <button
                type="button"
                onClick={() => {
                  const undo = snack.onUndo;
                  dismissSnack();
                  void undo();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-3 py-1.5 text-xs font-extrabold text-amber-500 hover:bg-amber-500/25"
              >
                <Undo2 className="h-3.5 w-3.5" />
                Undo
              </button>
              <button
                type="button"
                onClick={dismissSnack}
                aria-label="Dismiss"
                className="vault-text-muted shrink-0 rounded-full p-1.5 hover:text-amber-500"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {toast && !snack && (
            <div className="animate-vault-modal vault-card pointer-events-auto flex items-center gap-2 rounded-full border-emerald-500/40 px-4 py-2 text-xs font-bold shadow-2xl">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
              <span className="vault-text-primary truncate">{toast}</span>
            </div>
          )}
          {clipboardCountdown > 0 && !toast && !snack && (
            <div className="vault-card pointer-events-auto rounded-full px-3.5 py-1 font-mono text-[10px] font-bold text-amber-500 shadow-lg">
              Clipboard clears in {clipboardCountdown}s
            </div>
          )}
        </div>
      )}

      {/* Modals */}
      {isVaultUnlocked && modal.open && <VaultItemModal />}
      {isVaultUnlocked && importExportModal.open && <VaultImportExportModal />}
      {isVaultUnlocked && <SpotlightModal />}
    </div>
  );
}
