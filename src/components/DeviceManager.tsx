"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Globe,
  Loader2,
  LogOut,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
} from "lucide-react";
import { useVault } from "@/components/VaultContext";
import type { DeviceSessionDTO } from "@/lib/device-types";

const REASON_LABEL: Record<string, string> = {
  user: "Signed out by you",
  user_all_others: "Signed out by you (all other devices)",
  logout: "Signed out on the device",
  replaced: "Replaced by a newer sign-in",
  limit: "Oldest session removed (session limit)",
  admin: "Ended by an administrator",
};

function fmt(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function ago(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

function DeviceIcon({ s }: { s: DeviceSessionDTO }) {
  const cls = "h-5 w-5";
  if (s.deviceType === "mobile") return <Smartphone className={cls} aria-hidden="true" />;
  if (s.deviceType === "tablet") return <Tablet className={cls} aria-hidden="true" />;
  if (s.client === "web") return <Globe className={cls} aria-hidden="true" />;
  return <Monitor className={cls} aria-hidden="true" />;
}

export function DeviceManager() {
  const { showToast } = useVault();
  const [sessions, setSessions] = useState<DeviceSessionDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyAll, setBusyAll] = useState(false);
  const [showPast, setShowPast] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/vault/devices", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.sessions) {
        setError(
          res.status === 423
            ? "Unlock your vault to manage devices."
            : j?.error || "Could not load your devices."
        );
        return;
      }
      setSessions(j.sessions as DeviceSessionDTO[]);
    } catch {
      setError("Network error while loading your devices.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revokeOne(id: string) {
    setBusyId(id);
    try {
      const res = await fetch(`/api/vault/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "include",
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        showToast(j?.error || "Could not sign that device out.");
        return;
      }
      showToast("Device signed out.");
      setConfirmId(null);
      await load();
    } catch {
      showToast("Network error. The device was not signed out.");
    } finally {
      setBusyId(null);
    }
  }

  async function revokeOthers() {
    setBusyAll(true);
    try {
      const res = await fetch("/api/vault/devices/revoke-others", {
        method: "POST",
        credentials: "include",
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        showToast(j?.error || "Could not sign out other devices.");
        return;
      }
      showToast(
        j.revokedCount > 0
          ? `Signed out ${j.revokedCount} other device${j.revokedCount === 1 ? "" : "s"}.`
          : "No other devices were signed in."
      );
      setConfirmAll(false);
      await load();
    } catch {
      showToast("Network error. Nothing was changed.");
    } finally {
      setBusyAll(false);
    }
  }

  if (loading && !sessions) {
    return (
      <div className="vault-text-muted py-10 text-center text-sm" role="status">
        <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" /> Loading devices…
      </div>
    );
  }

  if (error && !sessions) {
    return (
      <div className="space-y-3 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 text-center" role="alert">
        <AlertTriangle className="mx-auto h-6 w-6 text-rose-500" />
        <p className="text-xs text-rose-400">{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-extrabold text-zinc-950"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Try again
        </button>
      </div>
    );
  }

  const list = sessions ?? [];
  const active = list.filter((s) => s.status === "active");
  const past = list.filter((s) => s.status !== "active");
  const others = active.filter((s) => !s.current);

  return (
    <div className="space-y-4">
      {error && (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-500" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="vault-text-muted text-xs">
          {active.length} active session{active.length === 1 ? "" : "s"}. A device stays signed in for up to 30 days unless you sign it out.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh devices"
            className="vault-inset inline-flex min-h-10 min-w-10 items-center justify-center rounded-xl disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          {confirmAll ? (
            <>
              <button
                type="button"
                onClick={() => void revokeOthers()}
                disabled={busyAll}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-rose-500 px-3 py-2 text-xs font-extrabold text-white disabled:opacity-50"
              >
                {busyAll && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Confirm: sign out {others.length}
              </button>
              <button
                type="button"
                onClick={() => setConfirmAll(false)}
                className="vault-inset min-h-10 rounded-xl px-3 py-2 text-xs font-bold"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmAll(true)}
              disabled={others.length === 0}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-rose-500/50 px-3 py-2 text-xs font-extrabold text-rose-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign out all other devices
            </button>
          )}
        </div>
      </div>

      <ul className="space-y-2.5">
        {active.map((s) => (
          <li key={s.id} className="vault-inset rounded-2xl p-3.5">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 text-amber-500"><DeviceIcon s={s} /></div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="vault-text-primary truncate text-sm font-bold">{s.deviceName}</span>
                  {s.current && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-extrabold text-emerald-500">
                      <ShieldCheck className="h-3 w-3" /> This device
                    </span>
                  )}
                  <span className="rounded-full bg-zinc-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                    {s.client === "native" ? "App" : s.client === "desktop" ? "Desktop" : "Web"}
                  </span>
                </div>
                <dl className="vault-text-muted mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 text-[11px] sm:grid-cols-2">
                  {s.browser && (<div><dt className="inline font-bold">Client: </dt><dd className="inline">{s.browser}</dd></div>)}
                  <div><dt className="inline font-bold">Last active: </dt><dd className="inline">{s.current ? "now" : ago(s.lastActiveAt)}</dd></div>
                  <div>
                    <dt className="inline font-bold">Signed in: </dt>
                    <dd className="inline">{s.createdApproximate ? "before " : ""}{fmt(s.createdAt)}</dd>
                  </div>
                  <div><dt className="inline font-bold">Expires: </dt><dd className="inline">{fmt(s.expiresAt)}</dd></div>
                  {s.ipHint && (<div><dt className="inline font-bold">Network: </dt><dd className="inline font-mono">{s.ipHint}</dd></div>)}
                </dl>
              </div>
              {!s.current && (
                <div className="shrink-0">
                  {confirmId === s.id ? (
                    <div className="flex flex-col gap-1.5 sm:flex-row">
                      <button
                        type="button"
                        onClick={() => void revokeOne(s.id)}
                        disabled={busyId === s.id}
                        className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl bg-rose-500 px-3 py-2 text-xs font-extrabold text-white disabled:opacity-50"
                      >
                        {busyId === s.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Sign out
                      </button>
                      <button type="button" onClick={() => setConfirmId(null)} className="vault-inset min-h-10 rounded-xl px-3 py-2 text-xs font-bold">
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmId(s.id)}
                      aria-label={`Sign out ${s.deviceName}`}
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-rose-500/50 px-3 py-2 text-xs font-extrabold text-rose-400 hover:bg-rose-500/10"
                    >
                      <LogOut className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Sign out</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            {s.createdApproximate && (
              <p className="vault-text-muted mt-2 text-[10px]">
                This session started before device tracking was added, so its sign-in time and details are approximate.
              </p>
            )}
          </li>
        ))}
        {active.length === 0 && (
          <li className="vault-text-muted rounded-2xl p-4 text-center text-xs">No active sessions found.</li>
        )}
      </ul>

      {past.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowPast((v) => !v)}
            aria-expanded={showPast}
            className="vault-text-muted min-h-10 text-xs font-bold underline"
          >
            {showPast ? "Hide" : "Show"} {past.length} ended session{past.length === 1 ? "" : "s"}
          </button>
          {showPast && (
            <ul className="mt-2 space-y-1.5">
              {past.map((s) => (
                <li key={s.id} className="vault-inset flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-[11px]">
                  <span className="vault-text-primary font-bold">{s.deviceName}</span>
                  <span className="vault-text-muted">
                    {s.status === "revoked"
                      ? `${REASON_LABEL[s.revokedReason ?? "user"] ?? "Signed out"} · ${s.revokedAt ? ago(s.revokedAt) : ""}`
                      : `Expired · ${fmt(s.expiresAt)}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
