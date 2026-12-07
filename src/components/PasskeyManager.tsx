"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Fingerprint, Loader2, Pencil, Trash2 } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { reauthenticateWithPin, registerWebBiometricPasskey } from "@/lib/webauthn-client";
import type { PasskeyDTO } from "@/lib/webauthn";

function fmt(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function PasskeyManager({
  supported,
  onCountChange,
}: {
  supported: boolean;
  onCountChange?: (n: number) => void;
}) {
  const { showToast } = useVault();
  const [list, setList] = useState<PasskeyDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch("/api/vault/passkeys", { credentials: "include", cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(j?.passkeys)) {
        setError(j?.error || "Could not load your passkeys.");
        return;
      }
      setList(j.passkeys);
      onCountChange?.(j.passkeys.length);
    } catch {
      setError("Network error while loading your passkeys.");
    }
  }, [onCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  async function add() {
    setAdding(true);
    setActionError(null);
    try {
      await registerWebBiometricPasskey(navigator.platform || "Web Browser");
      showToast("Passkey added.");
      await load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Passkey setup failed.");
    } finally {
      setAdding(false);
    }
  }

  async function rename(id: string) {
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/vault/passkeys/${encodeURIComponent(id)}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: renameValue }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(j?.error || "Could not rename the passkey.");
        return;
      }
      setRenameId(null);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setActionError(null);
    try {
      const token = await reauthenticateWithPin(pin);
      const res = await fetch(`/api/vault/passkeys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "x-vault-reauth": token },
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(j?.error || "Could not remove the passkey.");
        return;
      }
      setRemoveId(null);
      setPin("");
      showToast("Passkey removed.");
      await load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not confirm your PIN.");
    } finally {
      setBusy(false);
      setPin("");
    }
  }

  return (
    <div className="vault-inset space-y-3 rounded-2xl p-4">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="flex items-start gap-3">
          <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
          <div className="min-w-0">
            <div className="vault-text-primary text-xs font-bold">
              Passkeys &amp; Biometric Unlock
              {list && list.length > 0 && (
                <span className="ml-2 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-extrabold text-emerald-500">
                  {list.length} registered
                </span>
              )}
            </div>
            <p className="vault-text-muted mt-0.5 text-[11px]">
              {supported
                ? "Unlock with Touch ID, Face ID, Windows Hello or a security key. Only the public half of each passkey is stored; the private key never leaves your device."
                : "Platform biometrics are unavailable in this browser; your 6-digit PIN remains active."}
            </p>
          </div>
        </div>
        {supported && (
          <button
            type="button"
            disabled={adding || (list?.length ?? 0) >= 8}
            onClick={() => void add()}
            className="inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-extrabold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {adding ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Fingerprint className="h-3.5 w-3.5" />}
            Add passkey
          </button>
        )}
      </div>

      {error && (
        <p className="flex items-center gap-2 text-xs text-rose-400" role="alert">
          <AlertTriangle className="h-3.5 w-3.5" /> {error}{" "}
          <button type="button" className="underline" onClick={() => void load()}>Retry</button>
        </p>
      )}
      {actionError && (
        <p className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-400" role="alert">
          {actionError}
        </p>
      )}

      {list && list.length === 0 && !error && (
        <p className="vault-text-muted text-[11px]">No passkeys registered yet.</p>
      )}

      <ul className="space-y-2">
        {(list ?? []).map((p) => (
          <li key={p.id} className="vault-card rounded-xl p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                {renameId === p.id ? (
                  <div className="flex gap-2">
                    <input
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      maxLength={60}
                      aria-label="Passkey name"
                      className="vault-input min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs"
                    />
                    <button type="button" disabled={busy || !renameValue.trim()} onClick={() => void rename(p.id)} className="rounded-lg bg-amber-500 px-3 text-xs font-extrabold text-zinc-950 disabled:opacity-50">Save</button>
                    <button type="button" onClick={() => setRenameId(null)} className="text-xs font-bold">Cancel</button>
                  </div>
                ) : (
                  <div className="vault-text-primary truncate text-xs font-bold">{p.label}</div>
                )}
                <div className="vault-text-muted mt-1 text-[11px]">
                  {p.attachment === "cross-platform" ? "Security key" : p.attachment === "platform" ? "Built-in biometrics" : "Passkey"}
                  {p.transports.length > 0 ? ` · ${p.transports.join(", ")}` : ""} · {p.algorithm}
                </div>
                <div className="vault-text-muted text-[11px]">
                  Added {fmt(p.createdAt)}{p.createdFrom ? ` from ${p.createdFrom}` : ""} · Last used {fmt(p.lastUsedAt)} · {p.useCount} unlock{p.useCount === 1 ? "" : "s"}
                </div>
              </div>
              {renameId !== p.id && removeId !== p.id && (
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" aria-label={`Rename ${p.label}`} onClick={() => { setRenameId(p.id); setRenameValue(p.label); setActionError(null); }} className="vault-inset inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" aria-label={`Remove ${p.label}`} onClick={() => { setRemoveId(p.id); setPin(""); setActionError(null); }} className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg border border-rose-500/50 text-rose-400">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
            {removeId === p.id && (
              <div className="mt-3 space-y-2 rounded-lg border border-rose-500/40 bg-rose-500/5 p-3">
                <p className="text-[11px] text-rose-300">
                  Confirm your Vault PIN to remove this passkey. You will still be able to unlock with your PIN.
                </p>
                <div className="flex gap-2">
                  <input
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={6}
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                    placeholder="6-digit PIN"
                    aria-label="Vault PIN"
                    className="vault-input min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs"
                  />
                  <button type="button" disabled={busy || pin.length !== 6} onClick={() => void remove(p.id)} className="inline-flex items-center gap-1 rounded-lg bg-rose-500 px-3 text-xs font-extrabold text-white disabled:opacity-50">
                    {busy && <Loader2 className="h-3 w-3 animate-spin" />} Remove
                  </button>
                  <button type="button" onClick={() => { setRemoveId(null); setPin(""); }} className="text-xs font-bold">Cancel</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
