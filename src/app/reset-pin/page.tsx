"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Mail,
  ShieldCheck,
} from "lucide-react";

function ResetPinInner() {
  const searchParams = useSearchParams();
  const token = (searchParams.get("token") || "").trim();

  const [checking, setChecking] = useState(true);
  const [valid, setValid] = useState(false);
  const [maskedEmail, setMaskedEmail] = useState<string | null>(null);
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setError("Missing reset token. Please click the button in your SSE Vault reset email.");
      setChecking(false);
      return;
    }

    fetch(`/api/vault/pin/email-reset?token=${encodeURIComponent(token)}`, {
      cache: "no-store",
    })
      .then(async (r) => {
        const j = (await r.json().catch(() => ({}))) as {
          valid?: boolean;
          email?: string | null;
          error?: string;
        };
        if (!r.ok || !j.valid) {
          setError(
            j.error || "This PIN reset link is invalid, expired, or already used."
          );
          setValid(false);
          return;
        }
        setValid(true);
        setMaskedEmail(j.email || null);
      })
      .catch(() => {
        setError("Could not verify reset link. Check your connection and try again.");
      })
      .finally(() => setChecking(false));
  }, [token]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(newPin)) {
      setError("New Vault PIN must be exactly 6 digits.");
      return;
    }
    if (newPin !== confirmPin) {
      setError("PINs do not match. Please enter the same 6 digits twice.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/vault/pin/email-reset", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, newPin, confirmPin }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !j.ok) {
        setError(j.error || "Could not reset your Vault PIN.");
        return;
      }
      setDone(true);
    } catch {
      setError("Network error while resetting your PIN.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center py-8">
      <div className="vault-card w-full space-y-5 rounded-3xl p-6 shadow-2xl sm:p-8">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-400 to-amber-600 text-zinc-950 shadow-lg shadow-amber-500/25">
            {done ? (
              <CheckCircle2 className="h-7 w-7" />
            ) : (
              <KeyRound className="h-7 w-7" />
            )}
          </div>
          <span className="rounded-full border border-amber-500/35 bg-amber-500/10 px-3 py-0.5 text-[10px] font-bold uppercase tracking-widest text-amber-500">
            SSE Vault · Email PIN Reset
          </span>
          <h1 className="vault-text-primary mt-2.5 text-xl font-black">
            {done ? "Vault PIN Reset Complete" : "Set a New 6-Digit Vault PIN"}
          </h1>
          {maskedEmail && !done && (
            <p className="vault-text-muted mt-1 inline-flex items-center gap-1.5 text-xs">
              <Mail className="h-3.5 w-3.5 text-amber-500" />
              Verified for <strong className="font-mono">{maskedEmail}</strong>
            </p>
          )}
        </div>

        {checking ? (
          <div className="vault-text-muted flex flex-col items-center gap-2 py-8 text-xs">
            <Loader2 className="h-6 w-6 animate-spin text-amber-500" />
            Verifying your one-time reset link...
          </div>
        ) : done ? (
          <div className="space-y-4 text-center">
            <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-xs font-semibold text-emerald-500">
              Your 6-digit SSE Vault PIN has been updated and all older sessions
              were cleared safely. None of your saved passwords were touched.
            </div>
            <Link
              href="/vault"
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 py-3 text-xs font-extrabold text-zinc-950 hover:bg-amber-400"
            >
              <ShieldCheck className="h-4 w-4" />
              Open SSE Vault
            </Link>
          </div>
        ) : !valid ? (
          <div className="space-y-4 text-center">
            <div className="flex items-start gap-2 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-3.5 text-left text-xs text-rose-400">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error || "Reset link is invalid or expired."}</span>
            </div>
            <Link
              href="/vault"
              className="vault-inset vault-text-primary inline-flex w-full items-center justify-center rounded-2xl py-3 text-xs font-bold hover:border-amber-500"
            >
              Back to SSE Vault
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div className="flex items-start gap-2 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-400">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="vault-text-secondary mb-1 block text-xs font-bold">
                  New 6-Digit PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={newPin}
                  onChange={(e) =>
                    setNewPin(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  placeholder="••••••"
                  className="vault-input w-full rounded-xl px-4 py-3 text-center font-mono text-base tracking-[0.4em]"
                />
              </div>

              <div>
                <label className="vault-text-secondary mb-1 block text-xs font-bold">
                  Confirm 6-Digit PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={confirmPin}
                  onChange={(e) =>
                    setConfirmPin(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  placeholder="••••••"
                  className="vault-input w-full rounded-xl px-4 py-3 text-center font-mono text-base tracking-[0.4em]"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 py-3 text-xs font-extrabold text-zinc-950 shadow-lg shadow-amber-500/20 hover:bg-amber-400 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ShieldCheck className="h-4 w-4" />
              )}
              Save New Vault PIN
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function ResetPinPage() {
  return (
    <Suspense
      fallback={
        <div className="vault-text-muted py-24 text-center text-sm">
          Loading reset page...
        </div>
      }
    >
      <ResetPinInner />
    </Suspense>
  );
}
