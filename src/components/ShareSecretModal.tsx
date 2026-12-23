"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Clock, Copy, Eye, KeyRound, Loader2, Share2, ShieldCheck, X } from "lucide-react";
import { useVault } from "@/components/VaultContext";

const EXPIRY = [
  { v: 10, label: "10 minutes" },
  { v: 60, label: "1 hour" },
  { v: 1440, label: "24 hours" },
  { v: 10080, label: "7 days" },
  { v: 43200, label: "30 days" },
];
const VIEWS = [1, 3, 5, 10, 25];

type FieldKey = "url" | "username" | "email" | "password" | "notes" | "customFields";

/**
 * Creates a revocable, time-limited share link. The decryption key is only in
 * the link's #fragment (never sent to or stored by any server), so the link is
 * shown ONCE here: if it is lost, revoke it and create a new one.
 */
export function ShareSecretModal({
  itemId,
  itemTitle,
  onClose,
}: {
  itemId: string;
  itemTitle: string;
  onClose: () => void;
}) {
  const { items, showToast } = useVault();
  const item = items.find((i) => i.id === itemId);
  const isNote = item?.entryType === "note";

  const available = useMemo(() => {
    if (!item) return [] as Array<{ key: FieldKey; label: string; secret?: boolean }>;
    const out: Array<{ key: FieldKey; label: string; secret?: boolean }> = [];
    if (isNote) {
      if (item.notes) out.push({ key: "notes", label: "Note", secret: true });
      return out;
    }
    if (item.url && !/\.local\/?$/.test(item.url)) out.push({ key: "url", label: "Website" });
    if (item.username) out.push({ key: "username", label: "Username" });
    if (item.email) out.push({ key: "email", label: "Email" });
    if (item.authType === "password" && item.password) out.push({ key: "password", label: "Password", secret: true });
    if (item.notes) out.push({ key: "notes", label: "Notes", secret: true });
    if (item.customFields.length) out.push({ key: "customFields", label: `Custom fields (${item.customFields.length})`, secret: true });
    return out;
  }, [item, isNote]);

  const [fields, setFields] = useState<Set<FieldKey>>(
    () => new Set<FieldKey>(isNote ? ["notes"] : ["username", "email", "password"])
  );
  const [expiry, setExpiry] = useState(60);
  const [maxViews, setMaxViews] = useState(1);
  const [usePasscode, setUsePasscode] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [loading, setLoading] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const chosen = available.filter((f) => fields.has(f.key));
  const canCreate = chosen.length > 0 && (!usePasscode || passcode.length >= 6) && !loading;

  async function create() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/vault/share", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId,
          expiresMinutes: expiry,
          maxViews,
          fields: chosen.map((f) => f.key),
          ...(usePasscode ? { passcode } : {}),
        }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.url) {
        setError(j?.error || "Could not create the share link.");
        return;
      }
      setShareUrl(j.url);
    } catch {
      setError("Network error. No link was created.");
    } finally {
      setLoading(false);
    }
  }

  async function copy() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      showToast("Link copied. Send the passcode (if any) through a different channel.");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast("Could not copy automatically. Select the link and copy it.");
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/60 p-3 sm:items-center" role="presentation" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="share-title" className="vault-card max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-3xl p-5" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="share-title" className="flex items-center gap-2 text-sm font-extrabold text-amber-500">
              <Share2 className="h-4 w-4 shrink-0" /> Share securely
            </h2>
            <p className="vault-text-muted truncate text-xs">{itemTitle}</p>
          </div>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className="min-h-9 min-w-9"><X className="h-4 w-4" /></button>
        </div>

        {!shareUrl ? (
          <>
            <fieldset className="space-y-1.5">
              <legend className="vault-text-secondary mb-1 text-xs font-bold">What to share</legend>
              {available.length === 0 && <p className="vault-text-muted text-xs">This entry has nothing that can be shared.</p>}
              {available.map((f) => (
                <label key={f.key} className="vault-inset flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-xs font-semibold">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-amber-500"
                    checked={fields.has(f.key)}
                    onChange={(e) => setFields((prev) => { const n = new Set(prev); e.target.checked ? n.add(f.key) : n.delete(f.key); return n; })}
                  />
                  {f.label}
                  {f.secret && <span className="vault-text-muted ml-auto text-[10px]">secret</span>}
                </label>
              ))}
            </fieldset>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-bold">
                <span className="mb-1 flex items-center gap-1"><Clock className="h-3 w-3" /> Expires after</span>
                <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))} className="vault-input min-h-10 w-full rounded-xl px-2 text-xs">
                  {EXPIRY.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
                </select>
              </label>
              <label className="block text-xs font-bold">
                <span className="mb-1 flex items-center gap-1"><Eye className="h-3 w-3" /> Max opens</span>
                <select value={maxViews} onChange={(e) => setMaxViews(Number(e.target.value))} className="vault-input min-h-10 w-full rounded-xl px-2 text-xs">
                  {VIEWS.map((v) => <option key={v} value={v}>{v === 1 ? "1 (one-time)" : v}</option>)}
                </select>
              </label>
            </div>

            <div className="space-y-1.5">
              <label className="flex min-h-10 cursor-pointer items-center gap-2 text-xs font-bold">
                <input type="checkbox" className="h-4 w-4 accent-amber-500" checked={usePasscode} onChange={(e) => setUsePasscode(e.target.checked)} />
                <KeyRound className="h-3.5 w-3.5" /> Require a passcode
              </label>
              {usePasscode && (
                <input type="text" autoComplete="off" value={passcode} onChange={(e) => setPasscode(e.target.value)} maxLength={64} placeholder="At least 6 characters" aria-label="Passcode" className="vault-input min-h-10 w-full rounded-xl px-3 text-xs" />
              )}
            </div>

            <ul className="vault-text-muted space-y-1 text-[11px] leading-relaxed">
              <li>• The secret is encrypted. The decryption key is only inside the link (after the “#”) and is never sent to or stored by our servers.</li>
              <li>• It is a snapshot: later edits to this entry do not change what was shared.</li>
              <li>• You can revoke the link any time under Shared links, and see when it was opened.</li>
            </ul>

            {error && <p className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-400" role="alert"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{error}</p>}

            <button type="button" disabled={!canCreate} onClick={() => void create()} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 text-sm font-extrabold text-zinc-950 disabled:opacity-50">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />} Create secure link
            </button>
          </>
        ) : (
          <div className="space-y-3">
            <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-500" role="status">
              Copy the link now. For your security it cannot be shown again; if you lose it, revoke it and make a new one.
            </p>
            <textarea readOnly rows={3} value={shareUrl} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" className="vault-input w-full resize-none break-all rounded-xl px-3 py-2 font-mono text-[11px]" />
            <button type="button" onClick={() => void copy()} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 text-sm font-extrabold text-zinc-950">
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied ? "Copied" : "Copy link"}
            </button>
            <p className="vault-text-muted text-[11px]">
              Expires {EXPIRY.find((o) => o.v === expiry)?.label ? `in ${EXPIRY.find((o) => o.v === expiry)?.label}` : ""} · {maxViews === 1 ? "opens once" : `up to ${maxViews} opens`}{usePasscode ? " · passcode required (send it separately)" : ""}.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
