"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarClock, Loader2 } from "lucide-react";
import { useVault } from "@/components/VaultContext";

interface MonitorState {
  enabled: boolean;
  frequency: "daily" | "weekly";
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  schedulerConfigured: boolean;
}

export function BreachMonitorCard() {
  const { showToast } = useVault();
  const [state, setState] = useState<MonitorState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/vault/breach-monitor", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j) return setError(j?.error || "Could not load scheduled-check settings.");
      setError(null);
      setState(j);
    } catch {
      setError("Network error.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(next: { enabled: boolean; frequency: "daily" | "weekly" }) {
    setBusy(true);
    try {
      const res = await fetch("/api/vault/breach-monitor", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) return showToast(j?.error || "Could not save.");
      setState(j);
      showToast(next.enabled ? "Scheduled breach checks on." : "Scheduled breach checks off.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="vault-card space-y-2.5 rounded-3xl p-4 sm:p-5">
      <h2 className="vault-text-primary flex items-center gap-2 text-sm font-extrabold">
        <CalendarClock className="h-4 w-4 text-amber-500" /> Scheduled breach monitoring
      </h2>
      {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
      {!state && !error && <p className="vault-text-muted text-xs" role="status"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Loading…</p>}
      {state && (
        <>
          <p className="vault-text-muted text-[11px] leading-relaxed">
            Optionally re-check your passwords automatically and get an alert only when a <em>new</em> breached password appears. Passwords are never sent anywhere: only the first 5 characters of each hash are looked up, and unchanged passwords are not re-checked for 7 days.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex min-h-10 cursor-pointer items-center gap-2 text-xs font-bold">
              <input type="checkbox" className="h-4 w-4 accent-amber-500" checked={state.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked, frequency: state.frequency })} />
              Check automatically
            </label>
            <select
              aria-label="Check frequency"
              value={state.frequency}
              disabled={busy || !state.enabled}
              onChange={(e) => void save({ enabled: true, frequency: e.target.value as "daily" | "weekly" })}
              className="vault-input min-h-10 rounded-lg px-2 text-xs disabled:opacity-50"
            >
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
            </select>
          </div>
          {state.enabled && !state.schedulerConfigured && (
            <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-500">
              Your choice is saved, but this server has no scheduler connected yet (the administrator must set <code>CRON_SECRET</code> and call the schedule endpoint). Use “Check breaches” for manual checks meanwhile.
            </p>
          )}
          {state.enabled && state.schedulerConfigured && (
            <p className="vault-text-muted text-[11px]">
              Last run: {state.lastRunAt ? new Date(state.lastRunAt).toLocaleString() : "not yet"} · Next: {state.nextRunAt ? new Date(state.nextRunAt).toLocaleString() : "soon"}
              {state.lastError ? ` · ${state.lastError}` : ""}
            </p>
          )}
        </>
      )}
    </section>
  );
}
