"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArchiveRestore,
  ArrowLeft,
  Archive,
  Loader2,
  Lock,
  LogIn,
  Search,
  Trash2,
} from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { SiteIcon } from "@/components/SiteIcon";
import { SwipeRow } from "@/components/SwipeRow";
import { getAccountDetailHref } from "@/lib/oauth-links";

export default function VaultArchivePage() {
  const {
    user,
    authLoading,
    archivedItems,
    vaultLoading,
    privacyBlur,
    archiveItems,
    trashItems,
  } = useVault();
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...archivedItems].sort((a, b) =>
      (b.archivedAt || "").localeCompare(a.archivedAt || "")
    );
    if (!q) return sorted;
    return sorted.filter(
      (i) =>
        i.label.toLowerCase().includes(q) ||
        i.appName.toLowerCase().includes(q) ||
        i.domainKey.toLowerCase().includes(q) ||
        (i.email || "").toLowerCase().includes(q) ||
        (i.username || "").toLowerCase().includes(q)
    );
  }, [archivedItems, query]);

  if (authLoading) {
    return (
      <div className="vault-text-muted py-20 text-center text-sm">
        Verifying session...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="vault-card mx-auto mt-12 max-w-md rounded-3xl p-8 text-center">
        <Lock className="mx-auto mb-3 h-10 w-10 text-amber-500" />
        <h1 className="vault-text-primary text-xl font-extrabold">
          Sign in required
        </h1>
        <Link
          href="/sign-in?next=/vault/archive"
          className="mt-5 inline-flex items-center gap-2 rounded-2xl bg-amber-500 px-5 py-2.5 text-xs font-extrabold text-zinc-950 hover:bg-amber-400"
        >
          <LogIn className="h-4 w-4" />
          Sign in with SSE Accounts
        </Link>
      </div>
    );
  }

  async function unarchive(id: string, identity: string) {
    setBusyId(id);
    try {
      await archiveItems([id], false, identity);
    } finally {
      setBusyId(null);
    }
  }

  async function trash(id: string, identity: string) {
    setBusyId(id);
    try {
      await trashItems([id], identity);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <Link
        href="/vault"
        className="vault-text-muted inline-flex items-center gap-1.5 text-xs font-bold hover:text-amber-500"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to All Apps
      </Link>

      <div>
        <h1 className="vault-text-primary flex items-center gap-2 text-2xl font-black">
          <Archive className="h-6 w-6 text-amber-500" />
          Archive
        </h1>
        <p className="vault-text-muted mt-1 text-xs">
          Archived entries are hidden from your Apps list, 2FA codes and health
          checks, but remain encrypted in your vault. Unarchive any entry to
          bring it back. Swipe right to unarchive, left to move to Trash.
        </p>
      </div>

      {archivedItems.length > 0 && (
        <div className="relative">
          <Search className="vault-text-muted pointer-events-none absolute left-3.5 top-2.5 h-4 w-4" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search archived entries..."
            className="vault-input w-full rounded-2xl py-2.5 pl-10 pr-4 text-xs"
          />
        </div>
      )}

      {vaultLoading && archivedItems.length === 0 ? (
        <div className="vault-text-muted py-16 text-center text-sm">
          Loading archive...
        </div>
      ) : list.length === 0 ? (
        <div className="vault-card rounded-3xl p-10 text-center">
          <Archive className="vault-text-muted mx-auto mb-3 h-10 w-10 opacity-50" />
          <div className="vault-text-primary text-base font-extrabold">
            {archivedItems.length === 0 ? "Archive is empty" : "No matches"}
          </div>
          <p className="vault-text-muted mt-1 text-xs">
            {archivedItems.length === 0
              ? "Swipe a card right on the Apps page to archive it."
              : "Try a different search."}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {list.map((item) => {
            const identity = item.email || item.username || item.label;
            return (
              <SwipeRow
                key={item.id}
                archiveLabel="Unarchive"
                archiveIcon="restore"
                onArchive={() => archiveItems([item.id], false, identity)}
                onDelete={() => trashItems([item.id], identity)}
              >
                <div className="vault-card flex flex-col justify-between gap-3 rounded-3xl p-4 sm:flex-row sm:items-center">
                  <Link
                    href={getAccountDetailHref(item)}
                    className="flex min-w-0 items-center gap-3"
                  >
                    <SiteIcon
                      domainOrUrl={item.domainKey}
                      label={item.appName}
                      size="md"
                    />
                    <div className="min-w-0">
                      <div className="vault-text-primary truncate text-sm font-extrabold">
                        {item.label}
                      </div>
                      <div
                        className={`vault-text-muted truncate font-mono text-[11px] ${
                          privacyBlur ? "select-none blur-sm" : ""
                        }`}
                      >
                        {item.email || item.username || item.domainKey}
                      </div>
                    </div>
                  </Link>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void unarchive(item.id, identity)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-extrabold text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
                    >
                      {busyId === item.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      )}
                      Unarchive
                    </button>
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void trash(item.id, identity)}
                      className="vault-inset inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold text-rose-400 hover:border-rose-500 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Trash
                    </button>
                  </div>
                </div>
              </SwipeRow>
            );
          })}
        </div>
      )}
    </div>
  );
}
