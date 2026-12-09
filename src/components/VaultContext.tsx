"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { ReauthDialog } from "@/components/ReauthDialog";
import type { FolderDTO } from "@/lib/organize";
import type {
  VaultAppGroupSummary,
  VaultCategory,
  VaultItemDTO,
} from "@/lib/vault-types";

export interface VaultUser {
  userId: string;
  name: string;
  username: string | null;
  email: string;
  image: string | null;
  discordId: string | null;
  sseRole: string;
  accountsUrl: string;
}

export interface ClientPinStatus {
  hasPin: boolean;
  unlocked: boolean;
  autoLockMinutes: number;
  failedAttempts: number;
  lockedUntil: string | null;
  hasWebAuthn?: boolean;
  webAuthnCount?: number;
  hasSecurityQuestions?: boolean;
  securityQuestions?: string[];
  canResetPin?: boolean;
  emailAlertsConfigured?: boolean;
  emailAlertsEnabled?: boolean;
}

interface ModalRequest {
  open: boolean;
  editingItem: VaultItemDTO | null;
  lockedDomain: string | null;
  presetOAuthParent: VaultItemDTO | null;
}

interface VaultContextValue {
  user: VaultUser | null;
  authLoading: boolean;
  pinStatus: ClientPinStatus | null;
  isVaultUnlocked: boolean;
  setPinStatus: (next: ClientPinStatus | null) => void;
  lockVault: () => Promise<void>;
  /** Active entries only (archived entries are excluded everywhere by default). */
  items: VaultItemDTO[];
  /** Entries the user archived (hidden from daily views, not deleted). */
  archivedItems: VaultItemDTO[];
  /** Everything that is not in the trash: active + archived. */
  allItems: VaultItemDTO[];
  vaultLoading: boolean;
  vaultError: string | null;
  activeKeyFingerprint: string | null;
  storesHexcodeInDb: boolean;
  recoveredCount: number;
  lockedCount: number;
  appGroups: VaultAppGroupSummary[];
  privacyBlur: boolean;
  setPrivacyBlur: (val: boolean | ((prev: boolean) => boolean)) => void;
  clipboardAutoClear: boolean;
  setClipboardAutoClear: (val: boolean) => void;
  lockOnBackground: boolean;
  setLockOnBackground: (val: boolean) => void;
  clipboardCountdown: number;
  copySensitiveText: (value: string, label: string) => Promise<void>;
  spotlightOpen: boolean;
  setSpotlightOpen: (val: boolean) => void;
  modal: ModalRequest;
  openAddModal: (lockedDomain?: string | null, presetOAuthParent?: VaultItemDTO | null) => void;
  openEditModal: (item: VaultItemDTO, lockedDomain?: string | null) => void;
  closeModal: () => void;
  importExportModal: { open: boolean; tab: "import" | "export" };
  openImportExportModal: (tab?: "import" | "export") => void;
  closeImportExportModal: () => void;
  refreshUser: () => Promise<VaultUser | null>;
  refreshVault: () => Promise<void>;
  upsertItem: (item: VaultItemDTO) => void;
  removeItem: (id: string) => void;
  clearUser: () => void;
  toast: string | null;
  showToast: (msg: string) => void;
  /** Toast with an Undo button (used by swipe actions). */
  snack: UndoSnack | null;
  showUndoToast: (message: string, onUndo: () => void | Promise<void>) => void;
  dismissSnack: () => void;
  /** Per-user (per-browser) preference for swipe-to-archive / swipe-to-delete. */
  swipePrefs: SwipePrefs;
  setSwipePrefs: (patch: Partial<SwipePrefs>) => void;
  archiveItems: (ids: string[], archived: boolean, label?: string) => Promise<boolean>;
  trashItems: (ids: string[], label?: string) => Promise<boolean>;
  /** Folders (Phase 3) and the current list filters shared by sidebar + home. */
  folders: FolderDTO[];
  refreshFolders: () => Promise<void>;
  folderFilter: string | "none" | null;
  setFolderFilter: (v: string | "none" | null) => void;
  tagFilter: string | null;
  setTagFilter: (v: string | null) => void;
  /** Distinct tags across active + archived entries with counts. */
  tags: Array<{ tag: string; count: number }>;
  /**
   * Ask for the Vault PIN before a sensitive action. Resolves with a short-lived
   * token (cached ~4.5 min), or null if the user cancels.
   */
  requestReauth: (reason: string) => Promise<string | null>;
}

export interface SwipePrefs {
  enabled: boolean;
  archive: boolean;
  delete: boolean;
}

export interface UndoSnack {
  message: string;
  onUndo: () => void | Promise<void>;
}

const SWIPE_KEY = "sse-vault-swipe";
const DEFAULT_SWIPE: SwipePrefs = { enabled: true, archive: true, delete: true };

const VaultContext = createContext<VaultContextValue | null>(null);

export function VaultProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [user, setUser] = useState<VaultUser | null>(null);
  const [pinStatus, setPinStatus] = useState<ClientPinStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);

  const [allItems, setAllItems] = useState<VaultItemDTO[]>([]);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [activeKeyFingerprint, setActiveKeyFingerprint] = useState<string | null>(
    null
  );
  const [storesHexcodeInDb, setStoresHexcodeInDb] = useState(true);

  const [privacyBlur, setPrivacyBlur] = useState(false);
  const [clipboardAutoClear, setClipboardAutoClearState] = useState(true);
  const [lockOnBackground, setLockOnBackgroundState] = useState(false);
  const [clipboardCountdown, setClipboardCountdown] = useState(0);

  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const [modal, setModal] = useState<ModalRequest>({
    open: false,
    editingItem: null,
    lockedDomain: null,
    presetOAuthParent: null,
  });
  const [importExportModal, setImportExportModal] = useState<{
    open: boolean;
    tab: "import" | "export";
  }>({ open: false, tab: "import" });

  const [toast, setToast] = useState<string | null>(null);

  const inflightAuthRef = useRef<Promise<VaultUser | null> | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const clipTimerRef = useRef<number | null>(null);

  const [snack, setSnack] = useState<UndoSnack | null>(null);
  const snackTimerRef = useRef<number | null>(null);
  const [swipePrefs, setSwipePrefsState] = useState<SwipePrefs>(DEFAULT_SWIPE);

  const allItemsRef = useRef<VaultItemDTO[]>([]);
  allItemsRef.current = allItems;

  const items = useMemo(() => allItems.filter((i) => !i.archivedAt), [allItems]);
  const archivedItems = useMemo(
    () => allItems.filter((i) => Boolean(i.archivedAt)),
    [allItems]
  );

  const isVaultUnlocked = Boolean(
    user && pinStatus?.hasPin && pinStatus?.unlocked
  );

  useEffect(() => {
    const savedClip = window.localStorage.getItem("sse-vault-clip-clear");
    if (savedClip === "false") setClipboardAutoClearState(false);
    const savedBlur = window.localStorage.getItem("sse-vault-blur");
    if (savedBlur === "true") setPrivacyBlur(true);
    const savedBgLock = window.localStorage.getItem("sse-vault-bg-lock");
    if (savedBgLock === "true") setLockOnBackgroundState(true);
    try {
      const rawSwipe = window.localStorage.getItem(SWIPE_KEY);
      if (rawSwipe) {
        const parsed = JSON.parse(rawSwipe) as Partial<SwipePrefs>;
        setSwipePrefsState({
          enabled: parsed.enabled !== false,
          archive: parsed.archive !== false,
          delete: parsed.delete !== false,
        });
      }
    } catch {
      /* ignore corrupt prefs */
    }
  }, []);

  const setSwipePrefs = useCallback((patch: Partial<SwipePrefs>) => {
    setSwipePrefsState((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem(SWIPE_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }, []);

  const setClipboardAutoClear = useCallback((val: boolean) => {
    setClipboardAutoClearState(val);
    window.localStorage.setItem("sse-vault-clip-clear", String(val));
  }, []);

  const setLockOnBackground = useCallback((val: boolean) => {
    setLockOnBackgroundState(val);
    window.localStorage.setItem("sse-vault-bg-lock", String(val));
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 3200);
  }, []);

  const copySensitiveText = useCallback(
    async (value: string, label: string) => {
      try {
        await navigator.clipboard.writeText(value);
        showToast(
          clipboardAutoClear
            ? `${label} copied · auto-clears in 30s`
            : `${label} copied to clipboard.`
        );
        if (clipTimerRef.current) {
          window.clearInterval(clipTimerRef.current);
          clipTimerRef.current = null;
        }
        if (clipboardAutoClear) {
          setClipboardCountdown(30);
          clipTimerRef.current = window.setInterval(() => {
            setClipboardCountdown((prev) => {
              if (prev <= 1) {
                if (clipTimerRef.current) {
                  window.clearInterval(clipTimerRef.current);
                  clipTimerRef.current = null;
                }
                navigator.clipboard.writeText("").catch(() => {});
                return 0;
              }
              return prev - 1;
            });
          }, 1000);
        }
      } catch {
        showToast(`Could not copy ${label}.`);
      }
    },
    [clipboardAutoClear, showToast]
  );

  const refreshUser = useCallback(async (): Promise<VaultUser | null> => {
    if (inflightAuthRef.current) return inflightAuthRef.current;

    const promise = (async () => {
      try {
        let res = await fetch("/api/me", {
          cache: "no-store",
          credentials: "include",
        });
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 400));
          res = await fetch("/api/me", {
            cache: "no-store",
            credentials: "include",
          });
        }
        if (!res.ok) return null;
        const d = (await res.json()) as {
          authenticated?: boolean;
          user?: VaultUser | null;
          pinStatus?: ClientPinStatus | null;
        };
        const nextUser = d.authenticated && d.user ? d.user : null;
        setUser(nextUser);
        setPinStatus(nextUser ? d.pinStatus || null : null);
        return nextUser;
      } catch {
        return null;
      } finally {
        setAuthLoading(false);
        inflightAuthRef.current = null;
      }
    })();

    inflightAuthRef.current = promise;
    return promise;
  }, []);

  // ---- Phase 3: folders, filters, re-authentication ------------------------
  const [folders, setFolders] = useState<FolderDTO[]>([]);
  const [folderFilter, setFolderFilter] = useState<string | "none" | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const reauthCache = useRef<{ token: string; exp: number } | null>(null);
  const [reauthPrompt, setReauthPrompt] = useState<{
    reason: string;
    resolve: (t: string | null) => void;
  } | null>(null);

  const refreshFolders = useCallback(async () => {
    try {
      const res = await fetch("/api/vault/folders", { credentials: "include", cache: "no-store" });
      if (!res.ok) return;
      const j = await res.json().catch(() => null);
      if (Array.isArray(j?.folders)) setFolders(j.folders as FolderDTO[]);
    } catch {
      /* folders are optional UI sugar; the vault itself still works */
    }
  }, []);

  const requestReauth = useCallback((reason: string) => {
    const cached = reauthCache.current;
    if (cached && cached.exp > Date.now()) return Promise.resolve(cached.token);
    return new Promise<string | null>((resolve) => {
      setReauthPrompt({
        reason,
        resolve: (t) => {
          if (t) reauthCache.current = { token: t, exp: Date.now() + 4.5 * 60 * 1000 };
          setReauthPrompt(null);
          resolve(t);
        },
      });
    });
  }, []);

  const refreshVault = useCallback(async () => {
    setVaultLoading(true);
    setVaultError(null);
    try {
      const res = await fetch("/api/vault", {
        cache: "no-store",
        credentials: "include",
        // Opt in to masked wallet data: sensitive numbers are fetched on demand
        // after PIN re-authentication instead of sitting in browser memory.
        headers: { "x-vault-wallet-masked": "1" },
      });
      if (res.status === 401) {
        setAllItems([]);
        return;
      }
      if (res.status === 423) {
        const j = await res.json().catch(() => ({}));
        setAllItems([]);
        setPinStatus((prev) => ({
          hasPin: Boolean(j.hasPin ?? prev?.hasPin),
          unlocked: false,
          autoLockMinutes: prev?.autoLockMinutes ?? 30,
          failedAttempts: prev?.failedAttempts ?? 0,
          lockedUntil: prev?.lockedUntil ?? null,
        }));
        return;
      }
      const j = await res.json();
      if (!res.ok) {
        setVaultError(j.error || "Could not load vault.");
        return;
      }
      setAllItems(Array.isArray(j.items) ? j.items : []);
      if (typeof j.activeKeyFingerprint === "string") {
        setActiveKeyFingerprint(j.activeKeyFingerprint);
      }
      if (typeof j.storesHexcodeInDb === "boolean") {
        setStoresHexcodeInDb(j.storesHexcodeInDb);
      }
    } catch {
      setVaultError("Network error while syncing vault.");
    } finally {
      setVaultLoading(false);
    }
  }, []);

  const dismissSnack = useCallback(() => {
    if (snackTimerRef.current) window.clearTimeout(snackTimerRef.current);
    snackTimerRef.current = null;
    setSnack(null);
  }, []);

  const showUndoToast = useCallback(
    (message: string, onUndo: () => void | Promise<void>) => {
      if (snackTimerRef.current) window.clearTimeout(snackTimerRef.current);
      setSnack({ message, onUndo });
      snackTimerRef.current = window.setTimeout(() => {
        setSnack(null);
        snackTimerRef.current = null;
      }, 6000);
    },
    []
  );

  const bulkRequest = useCallback(
    async (action: "archive" | "unarchive" | "trash" | "restore", ids: string[]) => {
      try {
        const res = await fetch("/api/vault/bulk", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ids }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    []
  );

  const archiveItems = useCallback(
    async (ids: string[], archived: boolean, label?: string): Promise<boolean> => {
      if (ids.length === 0) return false;
      const idSet = new Set(ids);
      const stamp = new Date().toISOString();
      // Optimistic update so the row disappears instantly.
      setAllItems((prev) =>
        prev.map((i) =>
          idSet.has(i.id) ? { ...i, archivedAt: archived ? stamp : null } : i
        )
      );
      const ok = await bulkRequest(archived ? "archive" : "unarchive", ids);
      if (!ok) {
        setAllItems((prev) =>
          prev.map((i) =>
            idSet.has(i.id) ? { ...i, archivedAt: archived ? null : stamp } : i
          )
        );
        showToast(archived ? "Could not archive. Try again." : "Could not restore from archive.");
        return false;
      }
      const noun = label || (ids.length === 1 ? "Entry" : `${ids.length} entries`);
      showUndoToast(archived ? `${noun} archived` : `${noun} restored to vault`, () =>
        void archiveItems(ids, !archived, label)
      );
      return true;
    },
    [bulkRequest, showToast, showUndoToast]
  );

  const trashItems = useCallback(
    async (ids: string[], label?: string): Promise<boolean> => {
      if (ids.length === 0) return false;
      const idSet = new Set(ids);
      // Read from a ref (not from inside the state updater) so we reliably keep
      // the removed rows around for a revert if the request fails.
      const removed = allItemsRef.current.filter((i) => idSet.has(i.id));
      setAllItems((prev) => prev.filter((i) => !idSet.has(i.id)));
      const ok = await bulkRequest("trash", ids);
      if (!ok) {
        setAllItems((prev) => [...removed, ...prev]);
        showToast("Could not move to Trash. Try again.");
        return false;
      }
      const noun = label || (ids.length === 1 ? "Entry" : `${ids.length} entries`);
      showUndoToast(`${noun} moved to Trash`, async () => {
        const restored = await bulkRequest("restore", ids);
        if (restored) {
          await refreshVault();
          showToast("Restored from Trash.");
        } else {
          showToast("Could not undo. Restore it from the Trash Bin.");
        }
      });
      return true;
    },
    [bulkRequest, refreshVault, showToast, showUndoToast]
  );

  const lockVault = useCallback(async () => {
    try {
      await fetch("/api/vault/pin", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "lock" }),
      });
    } catch {
      // ignore network error; lock UI anyway
    }
    setAllItems([]);
    reauthCache.current = null;
    setSpotlightOpen(false);
    setModal({ open: false, editingItem: null, lockedDomain: null, presetOAuthParent: null });
    setImportExportModal({ open: false, tab: "import" });
    setPinStatus((prev) => (prev ? { ...prev, unlocked: false } : prev));
    showToast("Vault locked.");
  }, [showToast]);

  useEffect(() => {
    refreshUser();
  }, [pathname, refreshUser]);

  // Only fetch encrypted vault entries AFTER 6-digit PIN is verified & unlocked!
  useEffect(() => {
    if (!authLoading && isVaultUnlocked) {
      refreshVault();
      void refreshFolders();
    } else if (!authLoading && !isVaultUnlocked) {
      setAllItems([]);
    }
  }, [authLoading, isVaultUnlocked, refreshVault, refreshFolders]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!isVaultUnlocked) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSpotlightOpen((v) => !v);
      }
      if (e.key === "Escape") {
        setSpotlightOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVaultUnlocked]);

  // Auto-lock ONLY while the tab/app is in the background (or closed).
  // While you are looking at the vault it never locks on its own, no matter how
  // long you read or how little you click.
  useEffect(() => {
    if (!isVaultUnlocked) return;
    const mins = pinStatus?.autoLockMinutes ?? 1;
    if (mins <= 0) return; // "until browser closes": session cookie handles it

    let hiddenAt: number | null = null;
    let timer: number | null = null;
    const clear = () => {
      if (timer) window.clearTimeout(timer);
      timer = null;
    };

    function onVisibility() {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        clear();
        timer = window.setTimeout(() => void lockVault(), mins * 60 * 1000);
        return;
      }
      clear();
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = null;
      if (away >= mins * 60 * 1000) void lockVault();
      else void refreshUser(); // re-sync with the server after being away
    }

    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isVaultUnlocked, pinStatus?.autoLockMinutes, lockVault, refreshUser]);

  // If the server ever reports "locked" (HTTP 423) while the vault looks
  // unlocked, show the lock screen right away instead of failing silently on
  // the next save.
  const handleServerLocked = useCallback(() => {
    setAllItems([]);
    setSpotlightOpen(false);
    setModal({ open: false, editingItem: null, lockedDomain: null, presetOAuthParent: null });
    setImportExportModal({ open: false, tab: "import" });
    setPinStatus((prev) => (prev && prev.unlocked ? { ...prev, unlocked: false } : prev));
    showToast("Your vault session ended. Enter your PIN to continue.");
  }, [showToast]);

  useEffect(() => {
    const original = window.fetch;
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const res = await original(...args);
      if (res.status === 423) {
        try {
          const input = args[0];
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.pathname
                : input.url;
          if (/\/api\/vault(\/|\?|$)/.test(url) && !/\/api\/vault\/pin/.test(url)) {
            handleServerLocked();
          }
        } catch {
          /* never break a request because of lock detection */
        }
      }
      return res;
    };
    return () => {
      window.fetch = original;
    };
  }, [handleServerLocked]);

  // Optional immediate lock when switching tabs or minimizing the app
  useEffect(() => {
    if (!isVaultUnlocked || !lockOnBackground) return;

    function handleVisibility() {
      if (document.visibilityState === "hidden") {
        void lockVault();
      }
    }
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [isVaultUnlocked, lockOnBackground, lockVault]);


  const upsertItem = useCallback((saved: VaultItemDTO) => {
    setAllItems((prev) => {
      const exists = prev.some((i) => i.id === saved.id);
      const next = exists
        ? prev.map((i) => (i.id === saved.id ? saved : i))
        : [saved, ...prev];
      return next.sort(
        (a, b) =>
          Number(b.favorite) - Number(a.favorite) ||
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
    });
  }, []);

  const removeItem = useCallback((id: string) => {
    setAllItems((prev) => prev.filter((i) => i.id !== id));
  }, []);

  const clearUser = useCallback(() => {
    setUser(null);
    setPinStatus(null);
    setAllItems([]);
    setAuthLoading(false);
  }, []);

  const openAddModal = useCallback(
    (
      lockedDomain: string | null = null,
      presetOAuthParent: VaultItemDTO | null = null
    ) => {
      if (!isVaultUnlocked) return;
      setModal({
        open: true,
        editingItem: null,
        lockedDomain,
        presetOAuthParent,
      });
    },
    [isVaultUnlocked]
  );

  const openEditModal = useCallback(
    (item: VaultItemDTO, lockedDomain: string | null = null) => {
      if (!isVaultUnlocked) return;
      setModal({
        open: true,
        editingItem: item,
        lockedDomain,
        presetOAuthParent: null,
      });
    },
    [isVaultUnlocked]
  );

  const closeModal = useCallback(() => {
    setModal({
      open: false,
      editingItem: null,
      lockedDomain: null,
      presetOAuthParent: null,
    });
  }, []);

  const openImportExportModal = useCallback(
    (tab: "import" | "export" = "import") => {
      if (!isVaultUnlocked) return;
      setImportExportModal({ open: true, tab });
    },
    [isVaultUnlocked]
  );

  const closeImportExportModal = useCallback(() => {
    setImportExportModal((prev) => ({ ...prev, open: false }));
  }, []);

  const recoveredCount = useMemo(
    () =>
      allItems.filter(
        (i) =>
          i.decryptionStatus === "recovered_db_hex" ||
          i.decryptionStatus === "recovered_legacy_env"
      ).length,
    [allItems]
  );

  const lockedCount = useMemo(
    () => allItems.filter((i) => i.decryptionStatus === "locked").length,
    [allItems]
  );

  const appGroups = useMemo<VaultAppGroupSummary[]>(() => {
    const map = new Map<
      string,
      { domainKey: string; appName: string; items: VaultItemDTO[] }
    >();

    for (const item of items) {
      const key = item.domainKey || "other";
      let group = map.get(key);
      if (!group) {
        group = { domainKey: key, appName: item.appName || key, items: [] };
        map.set(key, group);
      }
      group.items.push(item);
    }

    return Array.from(map.values())
      .map((g) => {
        const oauthCount = g.items.filter((i) => i.authType === "oauth").length;
        const totpCount = g.items.filter((i) => Boolean(i.totpSecret)).length;
        const unusedCodesCount = g.items.reduce(
          (acc, i) => acc + i.securityCodes.filter((c) => !c.used).length,
          0
        );
        const totalCodesCount = g.items.reduce(
          (acc, i) => acc + i.securityCodes.length,
          0
        );
        const hasFavorite = g.items.some((i) => i.favorite);
        const hasLockedOrRecovered = g.items.some(
          (i) => i.decryptionStatus !== "ok"
        );
        const categories = Array.from(
          new Set(g.items.map((i) => i.category as VaultCategory))
        );
        const entryTypes = Array.from(
          new Set(g.items.map((i) => i.entryType || "login"))
        );
        const previewIdentities = g.items
          .map((i) => i.email || i.username || i.label)
          .filter(Boolean)
          .slice(0, 2);
        const latestUpdatedAt = g.items.reduce(
          (max, i) => (i.updatedAt > max ? i.updatedAt : max),
          g.items[0]?.updatedAt || ""
        );

        return {
          domainKey: g.domainKey,
          appName: g.appName,
          entryTypes,
          accountCount: g.items.length,
          oauthCount,
          totpCount,
          unusedCodesCount,
          totalCodesCount,
          hasFavorite,
          hasLockedOrRecovered,
          categories,
          previewIdentities,
          latestUpdatedAt,
        };
      })
      .sort(
        (a, b) =>
          Number(b.hasFavorite) - Number(a.hasFavorite) ||
          b.accountCount - a.accountCount ||
          a.appName.localeCompare(b.appName)
      );
  }, [items]);

  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of allItems) for (const t of it.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
    return Array.from(counts, ([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [allItems]);

  return (
    <VaultContext.Provider
      value={{
        user,
        authLoading,
        pinStatus,
        isVaultUnlocked,
        setPinStatus,
        lockVault,
        items,
        archivedItems,
        allItems,
        vaultLoading,
        vaultError,
        activeKeyFingerprint,
        storesHexcodeInDb,
        recoveredCount,
        lockedCount,
        appGroups,
        privacyBlur,
        setPrivacyBlur,
        clipboardAutoClear,
        setClipboardAutoClear,
        lockOnBackground,
        setLockOnBackground,
        clipboardCountdown,
        copySensitiveText,
        spotlightOpen,
        setSpotlightOpen,
        modal,
        openAddModal,
        openEditModal,
        closeModal,
        importExportModal,
        openImportExportModal,
        closeImportExportModal,
        refreshUser,
        refreshVault,
        upsertItem,
        removeItem,
        clearUser,
        toast,
        showToast,
        snack,
        showUndoToast,
        dismissSnack,
        swipePrefs,
        setSwipePrefs,
        archiveItems,
        trashItems,
        folders,
        refreshFolders,
        folderFilter,
        setFolderFilter,
        tagFilter,
        setTagFilter,
        tags,
        requestReauth,
      }}
    >
      {children}
      {reauthPrompt && (
        <ReauthDialog reason={reauthPrompt.reason} onDone={reauthPrompt.resolve} />
      )}
    </VaultContext.Provider>
  );
}

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext);
  if (!ctx) throw new Error("useVault must be used inside <VaultProvider>");
  return ctx;
}
