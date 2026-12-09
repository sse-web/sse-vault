"use client";

import { Banknote, CreditCard, FileText, IdCard, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { WALLET_KINDS, WALLET_SPECS, type WalletDetails, type WalletKind } from "@/lib/wallet";

const ICONS = { card: CreditCard, bank: Banknote, identity: IdCard, other: FileText } as const;

/** Kind picker + the fields for that kind. Sensitive inputs are masked until toggled. */
export function WalletFields({
  kind,
  onKindChange,
  details,
  onChange,
  lockKind,
}: {
  kind: WalletKind;
  onKindChange: (k: WalletKind) => void;
  details: WalletDetails;
  onChange: (d: WalletDetails) => void;
  /** Editing keeps the record type fixed. */
  lockKind?: boolean;
}) {
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const spec = WALLET_SPECS[kind];

  return (
    <div className="vault-inset space-y-3 rounded-2xl p-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Wallet record type">
        {WALLET_KINDS.map((k) => {
          const Icon = ICONS[WALLET_SPECS[k].icon === "bank" ? "bank" : WALLET_SPECS[k].icon === "id" ? "identity" : (WALLET_SPECS[k].icon as keyof typeof ICONS)];
          const active = k === kind;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={lockKind && !active}
              onClick={() => onKindChange(k)}
              className={`flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl border px-2 py-1.5 text-[11px] font-bold disabled:opacity-40 ${active ? "border-amber-500 bg-amber-500/10 text-amber-500" : "border-zinc-500/30"}`}
            >
              <Icon className="h-4 w-4" />
              {WALLET_SPECS[k].label}
            </button>
          );
        })}
      </div>
      <p className="vault-text-muted text-[11px]">{spec.description} Everything here is encrypted. Do not store online-banking passwords (use a Login) or scans of documents.</p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {spec.fields.map((f) => {
          const value = details[f.key] ?? "";
          const set = (v: string) => onChange({ ...details, [f.key]: v });
          const hide = f.sensitive && !shown[f.key];
          return (
            <div key={f.key} className={f.key === "cardNumber" || f.key === "accountNumber" ? "sm:col-span-2" : ""}>
              <label className="vault-text-secondary mb-1 block text-xs font-semibold" htmlFor={`wf-${f.key}`}>
                {f.label}
                {spec.required.includes(f.key) && <span className="text-rose-400"> *</span>}
              </label>
              {f.options ? (
                <select id={`wf-${f.key}`} value={value} onChange={(e) => set(e.target.value)} className="vault-input w-full rounded-xl px-3 py-2.5 text-xs">
                  <option value="">Choose…</option>
                  {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ) : (
                <div className="relative">
                  <input
                    id={`wf-${f.key}`}
                    type={hide ? "password" : "text"}
                    inputMode={f.inputMode}
                    autoComplete="off"
                    spellCheck={false}
                    value={value}
                    maxLength={f.maxLength}
                    onChange={(e) => set(e.target.value)}
                    placeholder={f.placeholder}
                    className="vault-input w-full rounded-xl px-3 py-2.5 pr-10 font-mono text-xs"
                  />
                  {f.sensitive && (
                    <button type="button" onClick={() => setShown((s) => ({ ...s, [f.key]: !s[f.key] }))} aria-label={hide ? `Show ${f.label}` : `Hide ${f.label}`} className="absolute right-1 top-1/2 min-h-9 min-w-9 -translate-y-1/2">
                      {hide ? <Eye className="mx-auto h-3.5 w-3.5" /> : <EyeOff className="mx-auto h-3.5 w-3.5" />}
                    </button>
                  )}
                </div>
              )}
              {f.hint && <p className="vault-text-muted mt-0.5 text-[10px]">{f.hint}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
