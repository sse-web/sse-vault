"use client";

import { useEffect, useState } from "react";
import { Sparkles, X } from "lucide-react";
import { CHANGELOG, LATEST_VERSION } from "@/lib/changelog.generated";

export const WHATS_NEW_SEEN_KEY = "sse-vault-seen-version";

/** Renders **bold** and `code` inside a changelog bullet. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return (
    <>
      {parts.map((p, i) => {
        if (p.startsWith("**") && p.endsWith("**")) {
          return (
            <strong key={i} className="vault-text-primary font-extrabold">
              {p.slice(2, -2)}
            </strong>
          );
        }
        if (p.startsWith("`") && p.endsWith("`")) {
          return (
            <code key={i} className="vault-inset rounded px-1 py-0.5 font-mono text-[11px]">
              {p.slice(1, -1)}
            </code>
          );
        }
        return <span key={i}>{p}</span>;
      })}
    </>
  );
}

function readSeen(): string | null {
  try {
    return window.localStorage.getItem(WHATS_NEW_SEEN_KEY);
  } catch {
    return null;
  }
}

function writeSeen(v: string) {
  try {
    window.localStorage.setItem(WHATS_NEW_SEEN_KEY, v);
  } catch {
    /* storage unavailable */
  }
}

/** True once per new version (after the vault is unlocked). */
export function useWhatsNewAutoOpen(enabled: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    if (readSeen() !== LATEST_VERSION) setOpen(true);
  }, [enabled]);
  return [open, setOpen] as const;
}

export function WhatsNewModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  function close() {
    writeSeen(LATEST_VERSION);
    setShowAll(false);
    onClose();
  }

  const entries = showAll ? CHANGELOG : CHANGELOG.slice(0, 1);

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={close}
      role="dialog"
      aria-modal="true"
      aria-label="What's new"
    >
      <div
        className="animate-vault-modal vault-card flex max-h-[85vh] w-full max-w-lg flex-col rounded-3xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="vault-divider flex items-center justify-between border-b px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-500">
              <Sparkles className="h-4.5 w-4.5" />
            </span>
            <div>
              <div className="vault-text-primary text-base font-black">What&apos;s new</div>
              <div className="vault-text-muted text-[11px]">
                SSE Vault {LATEST_VERSION}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="vault-text-muted rounded-xl p-2 hover:text-amber-500"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-6 overflow-y-auto px-5 py-4">
          {entries.map((entry) => (
            <section key={entry.version}>
              <div className="mb-1 flex items-baseline gap-2">
                <h3 className="vault-text-primary text-sm font-extrabold">
                  Version {entry.version}
                </h3>
                {entry.date && (
                  <span className="vault-text-muted font-mono text-[10px]">{entry.date}</span>
                )}
              </div>
              {entry.summary && (
                <p className="vault-text-secondary mb-2 text-xs">{entry.summary}</p>
              )}
              {entry.sections.map((sec) => (
                <div key={sec.title} className="mt-3">
                  <div className="mb-1.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-500">
                    {sec.title}
                  </div>
                  <ul className="space-y-1.5">
                    {sec.items.map((it, i) => (
                      <li key={i} className="vault-text-secondary flex gap-2 text-xs leading-relaxed">
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-amber-500" />
                        <span>
                          <Inline text={it} />
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>

        <div className="vault-divider flex items-center justify-between gap-2 border-t px-5 py-3">
          {CHANGELOG.length > 1 ? (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className="vault-text-muted text-xs font-bold hover:text-amber-500"
            >
              {showAll ? "Show latest only" : "Show previous versions"}
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            onClick={close}
            className="rounded-xl bg-amber-500 px-5 py-2 text-xs font-extrabold hover:bg-amber-400"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}
