"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Copy, ExternalLink, ShieldAlert, X } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { NO_SIGNALS_NOTE, analyzeUrl, summarizeAnalysis } from "@/lib/url-safety";

/**
 * Link to a saved website. Addresses with no warning signals open normally.
 * Addresses with caution/warning signals open a confirmation dialog that
 * explains each signal first. The check is local; nothing is sent anywhere,
 * and a clean result is never described as "safe".
 */
export function SafeLink({
  href,
  label,
  className,
  children,
}: {
  href: string;
  label?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { items, showToast } = useVault();
  const [open, setOpen] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const analysis = useMemo(
    () =>
      analyzeUrl(href, {
        label,
        knownDomains: Array.from(new Set(items.map((i) => i.domainKey).filter(Boolean))),
      }),
    [href, label, items]
  );
  const flagged = analysis.level !== "none";

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  function openAnyway() {
    setOpen(false);
    if (analysis.blocked) return;
    window.open(href, "_blank", "noopener,noreferrer");
  }

  return (
    <>
      <a
        href={analysis.blocked ? undefined : href}
        target="_blank"
        rel="noreferrer noopener"
        className={className}
        onClick={(e) => {
          if (flagged) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children}
        {flagged && (
          <span
            className={`ml-1 inline-flex shrink-0 ${analysis.level === "warning" ? "text-rose-500" : "text-amber-500"}`}
            title={summarizeAnalysis(analysis)}
          >
            <AlertTriangle className="h-3 w-3" aria-label={`Warning: ${summarizeAnalysis(analysis)}`} />
          </span>
        )}
      </a>

      {open && (
        <div
          className="fixed inset-0 z-[80] flex items-end justify-center bg-black/60 p-3 sm:items-center"
          role="presentation"
          onClick={() => setOpen(false)}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="safelink-title"
            className="vault-card max-h-[85vh] w-full max-w-md space-y-3 overflow-y-auto rounded-3xl p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h2 id="safelink-title" className={`flex items-center gap-2 text-sm font-extrabold ${analysis.level === "warning" ? "text-rose-500" : "text-amber-500"}`}>
                <ShieldAlert className="h-4 w-4 shrink-0" />
                {analysis.blocked ? "This link cannot be opened" : "Check this address before opening"}
              </h2>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="min-h-9 min-w-9">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="vault-inset break-all rounded-xl p-2.5 font-mono text-[11px]">
              {analysis.host ?? href}
              {analysis.registrableDomain && analysis.host !== analysis.registrableDomain && (
                <div className="vault-text-muted mt-1 font-sans text-[10px]">
                  Real site: <span className="font-bold">{analysis.registrableDomain}</span>
                </div>
              )}
            </div>

            <ul className="space-y-2">
              {analysis.signals.map((s) => (
                <li key={s.code} className="vault-inset rounded-xl p-3">
                  <div className={`text-xs font-bold ${s.severity === "warning" ? "text-rose-400" : "text-amber-400"}`}>{s.title}</div>
                  <p className="vault-text-muted mt-1 text-[11px] leading-relaxed">{s.explanation}</p>
                </li>
              ))}
            </ul>

            <p className="vault-text-muted text-[10px] leading-relaxed">
              These are automatic checks on the address only (nothing is sent to anyone). They can be wrong in both directions, and they cannot tell you a website is safe. If in doubt, type the site&apos;s address yourself or use its official app.
            </p>

            <div className="flex flex-col gap-2 sm:flex-row">
              <button ref={cancelRef} type="button" onClick={() => setOpen(false)} className="min-h-11 flex-1 rounded-xl bg-amber-500 px-4 py-2 text-xs font-extrabold text-zinc-950">
                Go back
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(href).then(() => showToast("Address copied (not opened)."));
                }}
                className="vault-inset inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold"
              >
                <Copy className="h-3.5 w-3.5" /> Copy
              </button>
              {!analysis.blocked && (
                <button type="button" onClick={openAnyway} className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-rose-500/50 px-4 py-2 text-xs font-bold text-rose-400">
                  <ExternalLink className="h-3.5 w-3.5" /> Open anyway
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export { NO_SIGNALS_NOTE };
