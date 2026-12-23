"use client";

import { useEffect, useRef, useState } from "react";
import { Banknote, Check, Copy, CreditCard, Eye, EyeOff, FileText, IdCard, Loader2 } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { WALLET_SPECS, type WalletDetails } from "@/lib/wallet";
import type { VaultItemDTO } from "@/lib/vault-types";

const ICON = { card: CreditCard, bank: Banknote, identity: IdCard, other: FileText } as const;
const AUTO_HIDE_MS = 30_000;

/**
 * Wallet record display. Sensitive values are masked by default. For masked
 * payloads the real values are fetched only after PIN re-authentication, kept
 * in this component's memory, copied through the clipboard auto-clear helper,
 * and hidden again after 30 seconds or when the card unmounts.
 */
export function WalletRecordBlock({ item }: { item: VaultItemDTO }) {
  const { requestReauth, copySensitiveText, privacyBlur, showToast } = useVault();
  const kind = item.walletKind ?? "card";
  const spec = WALLET_SPECS[kind];
  const Icon = ICON[kind === "identity" ? "identity" : (kind as keyof typeof ICON)];
  const [revealed, setRevealed] = useState<WalletDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const hide = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    setRevealed(null);
  };
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  // Any change of the underlying record hides previously revealed values.
  useEffect(() => { hide(); }, [item.id, item.updatedAt]);

  async function reveal() {
    // Legacy (unmasked) payloads already contain the values.
    if (!item.walletMasked && item.walletDetails) {
      setRevealed(item.walletDetails);
    } else {
      setBusy(true);
      try {
        const token = await requestReauth("Confirm your PIN to reveal this wallet record.");
        if (!token) return;
        const res = await fetch(`/api/vault/${item.id}/reveal`, {
          method: "POST",
          credentials: "include",
          headers: { "x-vault-reauth": token },
        });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j?.walletDetails) {
          showToast(j?.error || "Could not reveal this record.");
          return;
        }
        setRevealed(j.walletDetails as WalletDetails);
      } catch {
        showToast("Network error. Nothing was revealed.");
        return;
      } finally {
        setBusy(false);
      }
    }
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(hide, AUTO_HIDE_MS);
  }

  async function copy(key: string, value: string, label: string) {
    await copySensitiveText(value, label);
    setCopied(key);
    window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
  }

  const summary = item.walletSummary;

  return (
    <div className="vault-inset space-y-2.5 rounded-2xl p-3.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-500">
          <Icon className="h-3.5 w-3.5" /> {spec.label}
        </span>
        {revealed ? (
          <button type="button" onClick={hide} className="vault-text-muted inline-flex min-h-8 items-center gap-1 text-[10px] font-bold hover:text-amber-500">
            <EyeOff className="h-3 w-3" /> Hide
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={() => void reveal()} className="vault-text-muted inline-flex min-h-8 items-center gap-1 text-[10px] font-bold hover:text-amber-500 disabled:opacity-50">
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />} Reveal
          </button>
        )}
      </div>

      {!revealed && (
        <div>
          <div className={`vault-text-primary text-sm font-extrabold ${privacyBlur ? "blur-sm select-none" : ""}`}>{summary?.title ?? spec.label}</div>
          <div className="vault-text-muted text-[11px]">{summary?.subtitle ?? "Details hidden"}</div>
        </div>
      )}

      {revealed && (
        <dl className={`space-y-1.5 ${privacyBlur ? "blur-sm select-none" : ""}`}>
          {spec.fields
            .filter((f) => revealed[f.key])
            .map((f) => (
              <div key={f.key} className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <dt className="vault-text-muted text-[10px] font-bold uppercase tracking-wider">{f.label}</dt>
                  <dd className="vault-text-primary break-all font-mono text-[12px]">{revealed[f.key]}</dd>
                </div>
                <button type="button" onClick={() => void copy(f.key, revealed[f.key], f.label)} aria-label={`Copy ${f.label}`} className="vault-text-muted min-h-9 min-w-9 rounded-lg hover:text-amber-500">
                  {copied === f.key ? <Check className="mx-auto h-3.5 w-3.5 text-emerald-500" /> : <Copy className="mx-auto h-3.5 w-3.5" />}
                </button>
              </div>
            ))}
          <p className="vault-text-muted text-[10px]">Hides again in 30 seconds.</p>
        </dl>
      )}
    </div>
  );
}
