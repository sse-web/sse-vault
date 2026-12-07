"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Bell, BellOff, CheckCheck, Loader2, RefreshCw } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import type { NotificationDTO } from "@/lib/notifications";

interface PrefRow {
  type: string;
  label: string;
  description: string;
  severity: "info" | "warning" | "critical";
  inApp: boolean;
  email: boolean;
  emailEditable: boolean;
}
interface PrefsState {
  emailConfigured: boolean;
  emailMasterEnabled: boolean;
  events: PrefRow[];
}

const SEV: Record<string, string> = {
  critical: "border-rose-500/50 bg-rose-500/10",
  warning: "border-amber-500/40 bg-amber-500/10",
  info: "border-zinc-500/30 bg-zinc-500/5",
};

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export function NotificationCenter() {
  const { showToast } = useVault();
  const [list, setList] = useState<NotificationDTO[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [listError, setListError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<PrefsState | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setListError(null);
    try {
      const res = await fetch("/api/vault/notifications?limit=40", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.notifications) {
        setListError(res.status === 423 ? "Unlock your vault to see notifications." : j?.error || "Could not load notifications.");
        return;
      }
      setList(j.notifications);
      setUnread(j.unreadCount || 0);
    } catch {
      setListError("Network error while loading notifications.");
    }
  }, []);

  const loadPrefs = useCallback(async () => {
    setPrefsError(null);
    try {
      const res = await fetch("/api/vault/notification-preferences", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.events) {
        setPrefsError(j?.error || "Could not load notification settings.");
        return;
      }
      setPrefs(j);
    } catch {
      setPrefsError("Network error while loading notification settings.");
    }
  }, []);

  useEffect(() => {
    void loadList();
    void loadPrefs();
  }, [loadList, loadPrefs]);

  async function markAllRead() {
    const res = await fetch("/api/vault/notifications", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read_all" }),
    });
    if (res.ok) await loadList();
    else showToast("Could not mark notifications as read.");
  }

  async function toggle(row: PrefRow, channel: "inApp" | "email") {
    setSaving(`${row.type}:${channel}`);
    try {
      const res = await fetch("/api/vault/notification-preferences", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: { [row.type]: { inApp: channel === "inApp" ? !row.inApp : row.inApp, email: channel === "email" ? !row.email : row.email } } }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.events) {
        showToast(j?.error || "Could not save that setting.");
        return;
      }
      setPrefs(j);
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="vault-text-primary flex items-center gap-2 text-sm font-extrabold">
            <Bell className="h-4 w-4 text-amber-500" /> Recent alerts
            {unread > 0 && <span className="rounded-full bg-amber-500 px-2 py-0.5 text-[10px] font-extrabold text-zinc-950">{unread} new</span>}
          </h2>
          <div className="flex gap-2">
            <button type="button" onClick={() => void loadList()} aria-label="Refresh" className="vault-inset inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg">
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button type="button" disabled={unread === 0} onClick={() => void markAllRead()} className="vault-inset inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 text-xs font-bold disabled:opacity-40">
              <CheckCheck className="h-3.5 w-3.5" /> Mark all read
            </button>
          </div>
        </div>
        {listError && (
          <p className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-400" role="alert">
            <AlertTriangle className="h-4 w-4" /> {listError}
          </p>
        )}
        {!list && !listError && (
          <p className="vault-text-muted text-xs" role="status"><Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />Loading…</p>
        )}
        {list && list.length === 0 && (
          <div className="vault-inset rounded-2xl p-6 text-center text-xs vault-text-muted">
            <BellOff className="mx-auto mb-2 h-6 w-6" /> No security alerts yet. You will see new sign-ins, signed-out devices, PIN changes and more here.
          </div>
        )}
        <ul className="space-y-2">
          {(list ?? []).map((n) => (
            <li key={n.id} className={`rounded-2xl border p-3 ${SEV[n.severity] ?? SEV.info} ${n.read ? "opacity-70" : ""}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="text-xs font-extrabold">{!n.read && <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-amber-500" aria-label="Unread" />}{n.title}</div>
                <span className="vault-text-muted shrink-0 font-mono text-[10px]">{ago(n.createdAt)}</span>
              </div>
              <p className="vault-text-muted mt-1 text-[11px] leading-relaxed">{n.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="vault-text-primary text-sm font-extrabold">Notification settings</h2>
        {prefsError && (
          <p className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-400" role="alert">
            {prefsError} <button type="button" className="underline" onClick={() => void loadPrefs()}>Retry</button>
          </p>
        )}
        {prefs && (
          <>
            {!prefs.emailConfigured && (
              <p className="vault-text-muted rounded-xl border border-zinc-500/30 p-2.5 text-[11px]">Email alerts are not set up on this server, so only in-app alerts are delivered.</p>
            )}
            {prefs.emailConfigured && !prefs.emailMasterEnabled && (
              <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-500">Email security alerts are switched off in Settings, so no emails will be sent regardless of the choices below.</p>
            )}
            <ul className="space-y-2">
              {prefs.events.map((row) => (
                <li key={row.type} className="vault-inset rounded-2xl p-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="vault-text-primary text-xs font-bold">{row.label}</div>
                      <p className="vault-text-muted text-[11px]">{row.description}</p>
                    </div>
                    <div className="flex shrink-0 gap-4 text-[11px] font-bold">
                      {(["inApp", "email"] as const).map((ch) => {
                        const disabled = saving !== null || (ch === "email" && (!prefs.emailConfigured || !row.emailEditable));
                        return (
                          <label key={ch} className={`flex min-h-9 items-center gap-1.5 ${disabled ? "opacity-50" : "cursor-pointer"}`}>
                            <input type="checkbox" className="h-4 w-4 accent-amber-500" checked={row[ch]} disabled={disabled} onChange={() => void toggle(row, ch)} aria-label={`${row.label}: ${ch === "inApp" ? "in-app" : "email"}`} />
                            {ch === "inApp" ? "In-app" : "Email"}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            <p className="vault-text-muted text-[10px] leading-relaxed">Alerts never contain your passwords, entry names or other vault contents, only what happened, on which device, and when. Repeated identical events are sent once.</p>
          </>
        )}
        {!prefs && !prefsError && <p className="vault-text-muted text-xs" role="status">Loading settings…</p>}
      </section>
    </div>
  );
}
