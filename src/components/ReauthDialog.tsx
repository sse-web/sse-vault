"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Lock, X } from "lucide-react";
import { reauthenticateWithPin } from "@/lib/webauthn-client";

/**
 * PIN prompt used before revealing or changing sensitive wallet data.
 * Resolves with a short-lived re-authentication token (or null if cancelled).
 */
export function ReauthDialog({
  reason,
  onDone,
}: {
  reason: string;
  onDone: (token: string | null) => void;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onDone(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDone]);

  async function submit() {
    if (pin.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await reauthenticateWithPin(pin));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not confirm your PIN.");
      setPin("");
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 p-3 sm:items-center" role="presentation" onClick={() => onDone(null)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reauth-title"
        className="vault-card w-full max-w-sm space-y-3 rounded-3xl p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="reauth-title" className="flex items-center gap-2 text-sm font-extrabold text-amber-500">
            <Lock className="h-4 w-4" /> Confirm your Vault PIN
          </h2>
          <button type="button" onClick={() => onDone(null)} aria-label="Cancel" className="min-h-9 min-w-9">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="vault-text-muted text-xs">{reason}</p>
        <input
          ref={inputRef}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
          placeholder="6-digit PIN"
          aria-label="Vault PIN"
          className="vault-input min-h-12 w-full rounded-xl px-3 text-center font-mono text-lg tracking-[0.5em]"
        />
        {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
        <button
          type="button"
          disabled={pin.length !== 6 || busy}
          onClick={() => void submit()}
          className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 text-xs font-extrabold text-zinc-950 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} Confirm
        </button>
        <p className="vault-text-muted text-[10px]">You will not be asked again for a few minutes.</p>
      </div>
    </div>
  );
}
