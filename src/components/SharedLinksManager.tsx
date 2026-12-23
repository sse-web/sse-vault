"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, Clock, Eye, KeyRound, Loader2, RefreshCw, ShieldOff } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import type { OwnerShareDTO, ShareEventDTO } from "@/lib/share-service";

const STATUS: Record<OwnerShareDTO["status"], { label: string; cls: string }> = {
  active: { label: "Active", cls: "bg-emerald-500/15 text-emerald-500" },
  exhausted: { label: "Fully used", cls: "bg-zinc-500/15 text-zinc-400" },
  expired: { label: "Expired", cls: "bg-zinc-500/15 text-zinc-400" },
  revoked: { label: "Revoked", cls: "bg-rose-500/15 text-rose-400" },
};
const EVENT_LABEL: Record<string, string> = {
  created: "Link created",
  viewed: "Opened",
  denied_passcode: "Wrong passcode",
  denied_locked: "Blocked (too many wrong passcodes)",
  denied_unavailable: "Tried to open after it ended",
  revoked: "Revoked",
};

const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function SharedLinksManager() {
  const { allItems, showToast } = useVault();
  const [shares, setShares] = useState<OwnerShareDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, ShareEventDTO[] | "loading" | "error">>({});
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch("/api/vault/shares", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.shares) return setError(res.status === 423 ? "Unlock your vault to see shared links." : j?.error || "Could not load shared links.");
      setShares(j.shares);
    } catch {
      setError("Network error.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function toggle(id: string) {
    if (open === id) return setOpen(null);
    setOpen(id);
    setEvents((e) => ({ ...e, [id]: "loading" }));
    try {
      const res = await fetch(`/api/vault/shares/${id}/events`, { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      setEvents((e) => ({ ...e, [id]: res.ok && j?.events ? j.events : "error" }));
    } catch {
      setEvents((e) => ({ ...e, [id]: "error" }));
    }
  }

  async function revoke(id: string) {
    setBusy(id);
    try {
      const res = await fetch(`/api/vault/shares/${id}`, { method: "DELETE", credentials: "include" });
      if (!res.ok) return showToast("Could not revoke that link.");
      showToast("Link revoked. It no longer works.");
      setConfirmId(null);
      await load();
    } finally {
      setBusy(null);
    }
  }

  if (error && !shares) {
    return (
      <div className="space-y-2 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 text-center text-xs text-rose-400" role="alert">
        <AlertTriangle className="mx-auto h-5 w-5" /> {error}{" "}
        <button type="button" className="underline" onClick={() => void load()}>Retry</button>
      </div>
    );
  }
  if (!shares) return <p className="vault-text-muted py-8 text-center text-sm" role="status"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</p>;
  if (shares.length === 0) {
    return (
      <div className="vault-inset rounded-2xl p-8 text-center text-xs vault-text-muted">
        You have not shared anything yet. Use the share button on a login or note to create a time-limited, revocable link.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button type="button" onClick={() => void load()} aria-label="Refresh" className="vault-inset inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg"><RefreshCw className="h-3.5 w-3.5" /></button>
      </div>
      <ul className="space-y-2.5">
        {shares.map((s) => {
          const item = allItems.find((i) => i.id === s.itemId);
          const st = STATUS[s.status];
          const ev = events[s.id];
          return (
            <li key={s.id} className="vault-inset rounded-2xl p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="vault-text-primary truncate text-sm font-bold">{item ? item.label || item.appName : "Deleted entry"}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${st.cls}`}>{st.label}</span>
                    {s.hasPasscode && <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold text-amber-500"><KeyRound className="h-2.5 w-2.5" />Passcode</span>}
                  </div>
                  <p className="vault-text-muted mt-1 text-[11px]">
                    <Clock className="mr-1 inline h-3 w-3" />Created {fmt(s.createdAt)} · expires {fmt(s.expiresAt)} · <Eye className="mr-0.5 inline h-3 w-3" />{s.viewCount}/{s.maxViews} opened
                    {s.lastAccessedAt ? ` · last ${fmt(s.lastAccessedAt)}` : ""}
                  </p>
                </div>
                {s.status === "active" && (
                  confirmId === s.id ? (
                    <div className="flex gap-1.5">
                      <button type="button" disabled={busy === s.id} onClick={() => void revoke(s.id)} className="min-h-9 rounded-lg bg-rose-500 px-3 text-[11px] font-extrabold text-white disabled:opacity-50">Revoke now</button>
                      <button type="button" onClick={() => setConfirmId(null)} className="vault-inset min-h-9 rounded-lg px-3 text-[11px] font-bold">Cancel</button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setConfirmId(s.id)} className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-rose-500/50 px-3 text-[11px] font-bold text-rose-400">
                      <ShieldOff className="h-3.5 w-3.5" /> Revoke
                    </button>
                  )
                )}
              </div>
              <button type="button" onClick={() => void toggle(s.id)} aria-expanded={open === s.id} className="vault-text-muted mt-2 inline-flex min-h-8 items-center gap-1 text-[11px] font-bold underline">
                Access log <ChevronDown className={`h-3 w-3 transition ${open === s.id ? "rotate-180" : ""}`} />
              </button>
              {open === s.id && (
                <div className="mt-1.5">
                  {ev === "loading" && <p className="vault-text-muted text-[11px]">Loading…</p>}
                  {ev === "error" && <p className="text-[11px] text-rose-400">Could not load the access log.</p>}
                  {Array.isArray(ev) && (
                    <ul className="space-y-1">
                      {ev.map((e, i) => (
                        <li key={i} className="flex flex-wrap justify-between gap-2 text-[11px]">
                          <span className={e.type.startsWith("denied") ? "text-amber-500" : ""}>{EVENT_LABEL[e.type] ?? e.type}</span>
                          <span className="vault-text-muted">{fmt(e.at)}{e.device ? ` · ${e.device}` : ""}{e.ipHint ? ` · ${e.ipHint}` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="vault-text-muted text-[10px]">Recipients are shown only as a coarse network hint and device type; nothing about their identity is collected. The link itself (which contains the key) is never stored, so it cannot be shown again.</p>
    </div>
  );
}
