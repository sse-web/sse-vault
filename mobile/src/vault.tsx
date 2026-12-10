import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import * as Crypto from "expo-crypto";
import { api, ApiError, tokens } from "./api";
import { buildWalletSummary } from "./lib/wallet";
import { useAuth } from "./auth";
import { loadConflicts, loadOffline, loadOfflineQueue, saveConflicts, saveOffline, saveOfflineQueue } from "./offline";
import {
  addConflict,
  applyItemPatch,
  applyQueueToItems,
  captureBaseValues,
  classifyFailure,
  clientRequestIdForTemp,
  createMutex,
  deriveSyncStatus,
  enqueueOp,
  isTempId,
  resolveConflict,
  runQueue,
  type ConflictChoice,
  type QueueStore,
  type SyncApi,
  type SyncConflict,
  type SyncOp,
  type SyncStatus,
} from "./lib/sync-engine";
import { extractDomainKey, getAppNameForDomain, normalizeWebsiteUrl } from "./lib/domain";
import { clearPendingAutofillSaves, loadPendingAutofillSaves, syncVaultToAutofill, type PendingAutofillSave } from "./autofill";
import type { ItemInput, VaultItem } from "./types";

export interface AppGroup {
  domainKey: string;
  appName: string;
  items: VaultItem[];
}

interface VaultCtx {
  /** Active entries only: archived ones are excluded from every daily view. */
  items: VaultItem[];
  archivedItems: VaultItem[];
  /** Active + archived (not trashed). */
  allItems: VaultItem[];
  groups: AppGroup[];
  loading: boolean;
  syncing: boolean;
  pendingSyncCount: number;
  /** Phase 4: queued changes, entries that need a decision, and a user-facing status. */
  queue: SyncOp[];
  conflicts: SyncConflict[];
  syncStatus: SyncStatus;
  lastSyncedAt: number | null;
  /** Sends everything now, ignoring retry delays. */
  retryNow: () => Promise<void>;
  resolveConflictSafe: (conflictId: string, choice: ConflictChoice) => Promise<void>;
  error: string | null;
  savedAt: number | null;
  pendingAutofillSaves: PendingAutofillSave[];
  dismissPendingAutofillSaves: () => Promise<void>;
  refresh: () => Promise<void>;
  syncQueue: (opts?: { force?: boolean }) => Promise<void>;
  createItemSafe: (body: ItemInput) => Promise<VaultItem | null>;
  updateItemSafe: (id: string, body: ItemInput, opts?: { reauthToken?: string }) => Promise<void>;
  toggleCodeSafe: (itemId: string, codeId: string, used: boolean) => Promise<void>;
  deleteItemSafe: (id: string) => Promise<void>;
  archiveItemsSafe: (ids: string[], archived: boolean) => Promise<void>;
  trashItemsSafe: (ids: string[]) => Promise<void>;
  restoreTrashedSafe: (ids: string[]) => Promise<void>;
}

const Ctx = createContext<VaultCtx>(null as unknown as VaultCtx);
export const useVault = () => useContext(Ctx);

function normalizeVaultItem(raw: VaultItem): VaultItem {
  return {
    ...raw,
    entryType: raw.entryType === "note" || raw.entryType === "card" ? raw.entryType : "login",
    securityCodes: Array.isArray(raw.securityCodes) ? raw.securityCodes : [],
    customFields: Array.isArray(raw.customFields) ? raw.customFields : [],
    passwordHistory: Array.isArray(raw.passwordHistory) ? raw.passwordHistory : [],
    cardDetails: raw.cardDetails ?? null,
    // Entries cached by older app versions have none of the Phase 3 fields.
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    folderId: raw.folderId ?? null,
    noteFormat: raw.noteFormat === "markdown" ? "markdown" : "plain",
  };
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const newId = () => hex(Crypto.getRandomBytes(8));

/** Failures where the request may succeed later: keep the change and retry instead of showing an error. */
function isRecoverable(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  const k = classifyFailure({ status: e.status, code: e.data?.code });
  return k === "network" || k === "retry";
}

// One mutex for queue/conflict storage: every read-modify-write is a short critical section (no network inside).
const storeMutex = createMutex();
const queueStore: QueueStore = {
  loadQueue: () => loadOfflineQueue(),
  loadConflicts: () => loadConflicts(),
  mutateQueue: (fn) =>
    storeMutex(async () => {
      const next = fn(await loadOfflineQueue());
      await saveOfflineQueue(next);
      return next;
    }),
  mutateConflicts: (fn) =>
    storeMutex(async () => {
      const next = fn(await loadConflicts());
      await saveConflicts(next);
      return next;
    }),
};

const syncApi: SyncApi = {
  createItem: (body, clientRequestId) => api.createItem(body, clientRequestId),
  updateItem: (id, body, baseUpdatedAt) => api.updateItem(id, body, undefined, baseUpdatedAt),
  toggleCode: (id, codeId, used) => api.toggleCode(id, codeId, used),
  deleteItem: (id) => api.deleteItem(id),
};

const FOREGROUND_REFRESH_MS = 3 * 60_000;
const STALE_AFTER_MS = 30_000;

export function VaultProvider({ children }: { children: React.ReactNode }) {
  const { phase, offline, user, pinStatus } = useAuth();
  const [allItems, setAllItems] = useState<VaultItem[]>([]);
  const allItemsRef = useRef<VaultItem[]>([]);
  allItemsRef.current = allItems;
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [queue, setQueue] = useState<SyncOp[]>([]);
  const [conflicts, setConflicts] = useState<SyncConflict[]>([]);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [pendingAutofillSaves, setPendingAutofillSaves] = useState<PendingAutofillSave[]>([]);
  const inflightOps = useRef<Set<string>>(new Set());
  const running = useRef<Promise<void> | null>(null);
  const lastRefreshAt = useRef(0);

  const dismissPendingAutofillSaves = useCallback(async () => {
    await clearPendingAutofillSaves();
    setPendingAutofillSaves([]);
  }, []);

  const reloadSyncState = useCallback(async () => {
    const [q, c] = await Promise.all([loadOfflineQueue(), loadConflicts()]);
    setQueue(q);
    setConflicts(c);
    setPendingSyncCount(q.length);
    return { q, c };
  }, []);

  /** Adds an op to the persisted queue (merging edits of the same entry) and updates the counters. */
  const enqueue = useCallback(
    async (op: SyncOp) => {
      const next = await queueStore.mutateQueue((q) => enqueueOp(q, op, inflightOps.current));
      setQueue(next);
      setPendingSyncCount(next.length);
      return next;
    },
    []
  );

  const persistLocalItems = useCallback(
    async (nextItems: VaultItem[]) => {
      setAllItems(nextItems);
      setSavedAt(Date.now());
      void syncVaultToAutofill(nextItems.filter((i) => !i.archivedAt)).catch(() => {});
      await saveOffline({ items: nextItems, user, pinStatus }).catch(() => {});
    },
    [user, pinStatus]
  );

  /** Single-flight queue run. Never sends anything once the session has ended. */
  const syncQueue = useCallback(
    async (opts?: { force?: boolean }) => {
      if (offline) return;
      if (running.current) return running.current;
      const p = (async () => {
        setSyncing(true);
        try {
          const res = await runQueue({
            api: syncApi,
            store: queueStore,
            now: Date.now,
            isSessionActive: () => tokens.session !== null,
            newId,
            force: opts?.force,
            onInFlight: (id) => {
              inflightOps.current = id ? new Set([id]) : new Set();
            },
          });
          setNextRetryAt(res.nextAttemptAt);
          if (res.aborted === "auth" || res.aborted === "session-ended") setSessionEnded(true);
          setSyncError(res.aborted === "offline" ? "No connection. Changes are saved on this device and will be sent automatically." : null);
          // Reflect what the server now has for entries this run wrote (keeps base versions current).
          const touched = Object.values(res.updated).map(normalizeVaultItem);
          if (touched.length > 0 || Object.keys(res.created).length > 0) {
            const byId = new Map(touched.map((i) => [i.id, i]));
            const next = allItemsRef.current
              .filter((i) => !(i.id in res.created) || byId.has(res.created[i.id]))
              .map((i) => byId.get(i.id) ?? (i.id in res.created ? byId.get(res.created[i.id]) ?? i : i));
            const ids = new Set(next.map((i) => i.id));
            for (const t of touched) if (!ids.has(t.id)) next.unshift(t);
            setAllItems(next);
          }
        } catch (e) {
          setSyncError((e as Error).message || "Sync failed.");
        } finally {
          inflightOps.current = new Set();
          await reloadSyncState().catch(() => {});
          setSyncing(false);
        }
      })().finally(() => {
        running.current = null;
      });
      running.current = p;
      return p;
    },
    [offline, reloadSyncState]
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await reloadSyncState();

      if (offline) {
        const snap = await loadOffline();
        const normalized = (snap?.items ?? []).map(normalizeVaultItem);
        setAllItems(normalized);
        void syncVaultToAutofill(normalized.filter((i) => !i.archivedAt)).catch(() => {});
        setSavedAt(snap?.savedAt ?? null);
        if (!snap) setError("Offline copy is unavailable. Reconnect to load your vault.");
      } else {
        await syncQueue();
        const fresh = (await api.items()).map(normalizeVaultItem);
        // Pending local changes stay visible: a refresh must never make queued work look lost.
        const pending = await loadOfflineQueue();
        const merged = applyQueueToItems(fresh, pending, allItemsRef.current, new Date().toISOString());
        setAllItems(merged);
        const now = Date.now();
        setSavedAt(now);
        setLastSyncedAt(now);
        lastRefreshAt.current = now;
        setSyncError(null);
        void syncVaultToAutofill(merged.filter((i) => !i.archivedAt)).catch(() => {});
        void saveOffline({ items: merged, user, pinStatus }).catch(() => {});
        void loadPendingAutofillSaves().then(setPendingAutofillSaves).catch(() => {});
      }
    } catch (e) {
      setError((e as Error).message);
      setSyncError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [offline, user, pinStatus, syncQueue, reloadSyncState]);

  useEffect(() => {
    if (phase === "unlocked") void refresh();
    else {
      setAllItems([]);
      setQueue([]);
      setConflicts([]);
      setPendingSyncCount(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, offline]);

  // Retry recoverable failures automatically when their backoff is due.
  useEffect(() => {
    if (phase !== "unlocked" || offline || nextRetryAt === null) return;
    const wait = Math.max(1_000, nextRetryAt - Date.now());
    const t = setTimeout(() => void syncQueue(), wait);
    return () => clearTimeout(t);
  }, [phase, offline, nextRetryAt, syncQueue]);

  // Pick up changes made on other devices: when the app returns to the foreground and periodically while it is open.
  useEffect(() => {
    if (phase !== "unlocked" || offline) return;
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active" && Date.now() - lastRefreshAt.current > STALE_AFTER_MS) void refresh();
    });
    const iv = setInterval(() => {
      if (AppState.currentState === "active") void refresh();
    }, FOREGROUND_REFRESH_MS);
    return () => {
      sub.remove();
      clearInterval(iv);
    };
  }, [phase, offline, refresh]);

  // Keeps "synced 2 min ago" fresh without re-fetching anything.
  useEffect(() => {
    const iv = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(iv);
  }, []);

  const buildPlaceholder = useCallback((tempId: string, body: ItemInput): VaultItem => {
    const entryType = body.entryType || "login";
    const cleanUrl = body.url
      ? normalizeWebsiteUrl(body.url)
      : entryType === "note"
        ? "https://secure-note.local"
        : entryType === "card"
          ? "https://payment-cards.local"
          : "";
    const dom =
      extractDomainKey(cleanUrl) ||
      (entryType === "note" ? "secure-note.local" : entryType === "card" ? "payment-cards.local" : "other");
    const appName = getAppNameForDomain(dom);
    return {
      id: tempId,
      entryType,
      domainKey: dom,
      appName,
      label: body.label?.trim() || appName,
      url: cleanUrl,
      authType: body.authType || "password",
      oauthProvider: body.authType === "oauth" ? body.oauthProvider || "Google" : null,
      oauthProviderDomain: body.authType === "oauth" ? body.oauthProviderDomain || null : null,
      oauthLinkedItemId: body.authType === "oauth" ? body.oauthLinkedItemId || null : null,
      category: body.category || "personal",
      hasPasskey: Boolean(body.hasPasskey),
      email: body.email?.trim() || null,
      username: body.username?.trim() || null,
      password: body.password || null,
      totpSecret: body.totpSecret?.trim() || null,
      securityCodes: (body.securityCodes || []).map((c, idx) => ({
        id: `tmp_${idx}_${Date.now()}`,
        code: c,
        masked: "-".repeat(c.length),
        length: c.length,
        used: false,
        usedAt: null,
        locked: false,
      })),
      customFields: body.customFields || [],
      // Offline placeholder: only the masked summary is cached, never the wallet secrets.
      cardDetails: null,
      walletKind: body.entryType === "card" ? body.walletKind ?? "card" : null,
      walletDetails: null,
      walletMasked: body.entryType === "card",
      walletSummary:
        body.entryType === "card" && body.walletDetails
          ? buildWalletSummary(body.walletKind ?? "card", body.walletDetails)
          : null,
      tags: body.tags ?? [],
      folderId: body.folderId ?? null,
      noteFormat: body.noteFormat ?? "plain",
      passwordHistory: [],
      notes: body.notes?.trim() || null,
      favorite: Boolean(body.favorite),
      decryptionStatus: "ok",
      updatedAt: new Date().toISOString(),
    };
  }, []);

  const queueCreate = useCallback(
    async (body: ItemInput, clientRequestId?: string): Promise<VaultItem> => {
      const tempId = `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const localItem = buildPlaceholder(tempId, body);
      await enqueue({
        id: `op_${newId()}`,
        kind: "create",
        tempId,
        clientRequestId: clientRequestId ?? clientRequestIdForTemp(tempId),
        body,
        queuedAt: Date.now(),
        attempts: 0,
        nextAttemptAt: 0,
      });
      await persistLocalItems([localItem, ...allItemsRef.current]);
      return localItem;
    },
    [buildPlaceholder, enqueue, persistLocalItems]
  );

  const queueUpdate = useCallback(
    async (id: string, body: ItemInput) => {
      const current = allItemsRef.current.find((i) => i.id === id);
      await enqueue({
        id: `op_${newId()}`,
        kind: "update",
        itemId: id,
        body,
        // The server's version stamp as last seen; null for entries that do not exist on the server yet.
        baseUpdatedAt: isTempId(id) ? null : current?.updatedAt ?? null,
        baseValues: captureBaseValues(current, body),
        queuedAt: Date.now(),
        attempts: 0,
        nextAttemptAt: 0,
      });
      // updatedAt is deliberately NOT touched: it must keep the last server version so the next edit has a valid base.
      await persistLocalItems(
        allItemsRef.current.map((it) => (it.id === id ? applyItemPatch(it, body, it.updatedAt) : it))
      );
    },
    [enqueue, persistLocalItems]
  );

  const queueToggle = useCallback(
    async (itemId: string, codeId: string, used: boolean) => {
      await enqueue({ id: `op_${newId()}`, kind: "toggleCode", itemId, codeId, used, queuedAt: Date.now(), attempts: 0, nextAttemptAt: 0 });
      const stamp = new Date().toISOString();
      await persistLocalItems(
        allItemsRef.current.map((it) =>
          it.id !== itemId
            ? it
            : {
                ...it,
                securityCodes: it.securityCodes.map((sc) =>
                  sc.id !== codeId ? sc : { ...sc, used, usedAt: used ? stamp : null }
                ),
              }
        )
      );
    },
    [enqueue, persistLocalItems]
  );

  const queueDeletes = useCallback(
    async (ids: string[]) => {
      for (const id of ids) {
        await enqueue({ id: `op_${newId()}`, kind: "delete", itemId: id, queuedAt: Date.now(), attempts: 0, nextAttemptAt: 0 });
      }
      const idSet = new Set(ids);
      await persistLocalItems(allItemsRef.current.filter((i) => !idSet.has(i.id)));
    },
    [enqueue, persistLocalItems]
  );

  const queueArchive = useCallback(
    async (ids: string[], archived: boolean) => {
      for (const id of ids) {
        const current = allItemsRef.current.find((i) => i.id === id);
        await enqueue({
          id: `op_${newId()}`,
          kind: "update",
          itemId: id,
          body: { archived },
          baseUpdatedAt: isTempId(id) ? null : current?.updatedAt ?? null,
          baseValues: captureBaseValues(current, { archived }),
          queuedAt: Date.now(),
          attempts: 0,
          nextAttemptAt: 0,
        });
      }
      const idSet = new Set(ids);
      const stamp = new Date().toISOString();
      await persistLocalItems(
        allItemsRef.current.map((it) => (idSet.has(it.id) ? applyItemPatch(it, { archived }, it.updatedAt || stamp) : it))
      );
    },
    [enqueue, persistLocalItems]
  );

  const createItemSafe = useCallback(
    async (body: ItemInput): Promise<VaultItem | null> => {
      if (offline) return queueCreate(body);
      // The same token is used for the first attempt and for any retry, so a lost response cannot duplicate the entry.
      const clientRequestId = `c_${newId()}${newId()}`;
      try {
        const res = await api.createItem(body, clientRequestId);
        await refresh();
        return res?.item ?? null;
      } catch (e) {
        if (!isRecoverable(e)) throw e;
        const placeholder = await queueCreate(body, clientRequestId);
        setSyncError("Couldn’t reach the server. Saved on this device and will be sent automatically.");
        return placeholder;
      }
    },
    [offline, queueCreate, refresh]
  );

  const updateItemSafe = useCallback(
    async (id: string, body: ItemInput, opts?: { reauthToken?: string }) => {
      if (offline) {
        // Sensitive wallet changes need a live PIN re-authentication, so they are never queued.
        if (body.walletDetails) throw new Error("Changing wallet details needs an internet connection.");
        await queueUpdate(id, body);
        return;
      }
      const current = allItemsRef.current.find((i) => i.id === id);
      try {
        await api.updateItem(id, body, opts?.reauthToken, current?.updatedAt ?? null);
        await refresh();
      } catch (e) {
        const isConflict = e instanceof ApiError && e.status === 409 && e.data?.code === "SYNC_CONFLICT";
        const canQueue = !body.walletDetails && !opts?.reauthToken;
        if (!canQueue || (!isConflict && !isRecoverable(e))) throw e;
        // Hand the edit to the engine: it merges non-overlapping changes and parks real conflicts for review.
        await queueUpdate(id, body);
        const before = (await loadConflicts()).length;
        await syncQueue({ force: true });
        const after = await reloadSyncState();
        if (after.c.length > before) {
          await refresh();
          throw new Error(
            "This entry was also changed on another device. Nothing was overwritten: open Sync status to choose which version to keep."
          );
        }
        if (isConflict) await refresh();
      }
    },
    [offline, queueUpdate, refresh, syncQueue, reloadSyncState]
  );

  const toggleCodeSafe = useCallback(
    async (itemId: string, codeId: string, used: boolean) => {
      if (offline) return queueToggle(itemId, codeId, used);
      try {
        await api.toggleCode(itemId, codeId, used);
        await refresh();
      } catch (e) {
        if (!isRecoverable(e)) throw e;
        await queueToggle(itemId, codeId, used);
      }
    },
    [offline, queueToggle, refresh]
  );

  const deleteItemSafe = useCallback(
    async (id: string) => {
      if (offline) return queueDeletes([id]);
      try {
        await api.deleteItem(id);
        await refresh();
      } catch (e) {
        if (!isRecoverable(e)) throw e;
        await queueDeletes([id]);
      }
    },
    [offline, queueDeletes, refresh]
  );

  /**
   * Archive / unarchive. Optimistic (no spinner): the UI updates instantly, the
   * request follows, and on failure the previous list is restored (or, for a
   * connection problem, the change is queued and retried automatically).
   */
  const archiveItemsSafe = useCallback(
    async (ids: string[], archived: boolean) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const prev = allItemsRef.current;
      const stamp = new Date().toISOString();
      const next = prev.map((it) =>
        idSet.has(it.id) ? { ...it, archivedAt: archived ? stamp : null } : it
      );
      if (offline) return queueArchive(ids, archived);
      await persistLocalItems(next);
      try {
        await api.bulk({ action: archived ? "archive" : "unarchive", ids });
      } catch (e) {
        if (isRecoverable(e)) {
          await queueArchive(ids, archived);
          return;
        }
        await persistLocalItems(prev);
        throw e;
      }
    },
    [offline, persistLocalItems, queueArchive]
  );

  /** Move entries to the 30-day Trash (optimistic, offline-aware). */
  const trashItemsSafe = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const prev = allItemsRef.current;
      if (offline) return queueDeletes(ids);
      await persistLocalItems(prev.filter((it) => !idSet.has(it.id)));
      try {
        await api.bulk({ action: "trash", ids });
      } catch (e) {
        if (isRecoverable(e)) {
          await queueDeletes(ids);
          return;
        }
        await persistLocalItems(prev);
        throw e;
      }
    },
    [offline, persistLocalItems, queueDeletes]
  );

  /** Undo for trash. Needs a connection (trashed entries are not cached locally). */
  const restoreTrashedSafe = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0 || offline) return;
      await api.bulk({ action: "restore", ids });
      await refresh();
    },
    [offline, refresh]
  );

  const retryNow = useCallback(async () => {
    await syncQueue({ force: true });
    await refresh();
  }, [syncQueue, refresh]);

  /** Applies the user's decision. The decision is queued BEFORE the conflict is removed, so a crash cannot lose it. */
  const resolveConflictSafe = useCallback(
    async (conflictId: string, choice: ConflictChoice) => {
      const c = (await loadConflicts()).find((x) => x.id === conflictId);
      if (!c) return;
      const ops = resolveConflict(c, choice, {
        opId: `op_${newId()}`,
        clientRequestId: `c_${newId()}${newId()}`,
        now: Date.now(),
      });
      for (const op of ops) await enqueue(op);
      await queueStore.mutateConflicts((list) => list.filter((x) => x.id !== conflictId));
      await reloadSyncState();
      if (!offline) {
        await syncQueue({ force: true });
        await refresh();
      }
    },
    [enqueue, offline, refresh, reloadSyncState, syncQueue]
  );

  const syncStatus = useMemo(
    () =>
      deriveSyncStatus({
        offline,
        syncing: syncing || loading,
        queue,
        conflicts,
        sessionEnded,
        lastError: syncError,
        lastSyncedAt: offline ? savedAt : lastSyncedAt,
        now: clock,
      }),
    [offline, syncing, loading, queue, conflicts, sessionEnded, syncError, savedAt, lastSyncedAt, clock]
  );

  const items = useMemo(() => allItems.filter((i) => !i.archivedAt), [allItems]);
  const archivedItems = useMemo(() => allItems.filter((i) => Boolean(i.archivedAt)), [allItems]);

  const groups = useMemo<AppGroup[]>(() => {
    const map = new Map<string, AppGroup>();
    for (const i of items) {
      const key = i.domainKey || "other";
      const g = map.get(key) || { domainKey: key, appName: i.appName || key, items: [] };
      g.items.push(i);
      map.set(key, g);
    }
    return Array.from(map.values()).sort((a, b) => a.appName.localeCompare(b.appName));
  }, [items]);

  return (
    <Ctx.Provider
      value={{
        items,
        archivedItems,
        allItems,
        groups,
        loading,
        syncing,
        pendingSyncCount,
        queue,
        conflicts,
        syncStatus,
        lastSyncedAt,
        retryNow,
        resolveConflictSafe,
        error,
        savedAt,
        pendingAutofillSaves,
        dismissPendingAutofillSaves,
        refresh,
        syncQueue,
        createItemSafe,
        updateItemSafe,
        toggleCodeSafe,
        deleteItemSafe,
        archiveItemsSafe,
        trashItemsSafe,
        restoreTrashedSafe,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}
