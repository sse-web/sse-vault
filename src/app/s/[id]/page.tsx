"use client";

import { use, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, Eye, EyeOff, KeyRound, Loader2, Lock, ShieldCheck } from "lucide-react";

/**
 * Public page for a shared entry. The decryption key lives in the URL
 * fragment (#...), which browsers never send to the server. It is read once,
 * kept only in memory and immediately removed from the address bar, and the
 * payload is decrypted locally with WebCrypto.
 *
 * Opening the page does NOT use up a view; only pressing "Reveal" does, so
 * link previews and crawlers cannot burn a one-time link.
 */

interface SharedField { key: string; label: string; value: string; secret: boolean }
interface Payload { v: 1; title: string; entryType: "login" | "note"; fields: SharedField[] }
type Phase = "checking" | "unavailable" | "no-key" | "ready" | "opening" | "open" | "error";

const AAD_PREFIX = "sse-share|v1|";

function b64urlToBytes(s: string): Uint8Array {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64ToBytes(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function decrypt(id: string, keyB64u: string, ivB64: string, ctB64: string): Promise<Payload> {
  const key = await crypto.subtle.importKey("raw", b64urlToBytes(keyB64u) as BufferSource, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(ivB64) as BufferSource, additionalData: new TextEncoder().encode(AAD_PREFIX + id) as BufferSource },
    key,
    b64ToBytes(ctB64) as BufferSource
  );
  return JSON.parse(new TextDecoder().decode(plain)) as Payload;
}

export default function SharedEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const keyRef = useRef<string | null>(null);
  const [phase, setPhase] = useState<Phase>("checking");
  const [requiresPasscode, setRequiresPasscode] = useState(false);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [passcode, setPasscode] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [payload, setPayload] = useState<Payload | null>(null);
  const [viewsLeft, setViewsLeft] = useState<number | null>(null);
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    // Take the key out of the address bar straight away (history, screenshots, shoulder surfing).
    const key = window.location.hash.replace(/^#/, "");
    keyRef.current = key || null;
    if (key) window.history.replaceState(null, "", window.location.pathname);

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/s/${encodeURIComponent(id)}`, { cache: "no-store" });
        const j = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !j?.available) return setPhase("unavailable");
        setRequiresPasscode(Boolean(j.requiresPasscode));
        setExpiresAt(j.expiresAt ?? null);
        setPhase(keyRef.current ? "ready" : "no-key");
      } catch {
        if (!cancelled) {
          setMessage("Could not reach the server. Check your connection and reload.");
          setPhase("error");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  async function reveal() {
    if (!keyRef.current) return;
    setPhase("opening");
    setMessage(null);
    try {
      const res = await fetch(`/api/s/${encodeURIComponent(id)}/access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requiresPasscode ? { passcode } : {}),
        cache: "no-store",
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.ok) {
        if (j?.code === "PASSCODE_REQUIRED" || j?.code === "PASSCODE_WRONG" || j?.code === "LOCKED") {
          setMessage(j.error);
          setPhase("ready");
        } else if (j?.code === "RATE_LIMITED") {
          setMessage(j.error);
          setPhase("ready");
        } else {
          setPhase("unavailable");
        }
        return;
      }
      try {
        const data = await decrypt(id, keyRef.current, j.iv, j.ciphertext);
        setPayload(data);
        setViewsLeft(j.viewsLeft);
        setPhase("open");
      } catch {
        setMessage("This link is incomplete or has been altered, so it cannot be decrypted. Ask the sender for a new link. (If it was a one-time link, it has now been used.)");
        setPhase("error");
      }
    } catch {
      setMessage("Network error. Nothing was lost: try again.");
      setPhase("ready");
    }
  }

  async function copy(f: SharedField) {
    try {
      await navigator.clipboard.writeText(f.value);
      setCopied(f.key);
      setTimeout(() => setCopied((c) => (c === f.key ? null : c)), 1500);
    } catch {
      setMessage("Could not copy automatically. Select the text instead.");
    }
  }

  const shell = "mx-auto flex min-h-screen max-w-lg items-center justify-center p-4";
  const card = "w-full space-y-4 rounded-3xl border border-zinc-700/50 bg-zinc-900/70 p-6 text-zinc-100 shadow-xl";

  return (
    <main className={shell}>
      <div className={card}>
        <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-amber-500">
          <ShieldCheck className="h-4 w-4" /> SSE Vault · secure share
        </div>

        {phase === "checking" && (
          <p className="text-sm text-zinc-400" role="status"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Checking link…</p>
        )}

        {phase === "unavailable" && (
          <div className="space-y-2" role="alert">
            <h1 className="flex items-center gap-2 text-lg font-black"><Lock className="h-5 w-5 text-rose-500" /> This link is no longer available</h1>
            <p className="text-sm text-zinc-400">It may have expired, been revoked, or already been opened the maximum number of times. Ask the sender for a new link.</p>
          </div>
        )}

        {phase === "no-key" && (
          <div className="space-y-2" role="alert">
            <h1 className="flex items-center gap-2 text-lg font-black"><AlertTriangle className="h-5 w-5 text-amber-500" /> The link is incomplete</h1>
            <p className="text-sm text-zinc-400">The part after the “#” is missing, so it cannot be decrypted. Copy the entire link again (some chat apps cut it off) or ask the sender for a new one.</p>
          </div>
        )}

        {phase === "error" && (
          <div className="space-y-2" role="alert">
            <h1 className="flex items-center gap-2 text-lg font-black"><AlertTriangle className="h-5 w-5 text-rose-500" /> Could not open</h1>
            <p className="text-sm text-zinc-400">{message}</p>
          </div>
        )}

        {(phase === "ready" || phase === "opening") && (
          <div className="space-y-4">
            <h1 className="text-lg font-black">Someone shared a secret with you</h1>
            <ul className="space-y-1 text-xs text-zinc-400">
              <li>• It is encrypted: only this link can unlock it.</li>
              <li>• Opening it uses up one of its allowed views{expiresAt ? `; it expires ${new Date(expiresAt).toLocaleString()}` : ""}.</li>
              <li>• Only open links you expected, from someone you trust. SSE Vault never asks for your own passwords here.</li>
            </ul>
            {requiresPasscode && (
              <label className="block space-y-1">
                <span className="flex items-center gap-1.5 text-xs font-bold"><KeyRound className="h-3.5 w-3.5" /> Passcode (ask the sender)</span>
                <input
                  type="password"
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  autoComplete="off"
                  maxLength={64}
                  className="min-h-11 w-full rounded-xl border border-zinc-600 bg-zinc-950 px-3 text-sm"
                  onKeyDown={(e) => e.key === "Enter" && passcode.length >= 6 && void reveal()}
                />
              </label>
            )}
            {message && <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-400" role="alert">{message}</p>}
            <button
              type="button"
              onClick={() => void reveal()}
              disabled={phase === "opening" || (requiresPasscode && passcode.length < 6)}
              className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 text-sm font-extrabold text-zinc-950 disabled:opacity-50"
            >
              {phase === "opening" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
              Reveal secret
            </button>
          </div>
        )}

        {phase === "open" && payload && (
          <div className="space-y-4">
            <div>
              <h1 className="text-lg font-black">{payload.title}</h1>
              <p className="text-[11px] text-zinc-400">
                {viewsLeft === 0 ? "This was the last allowed view: the link no longer works. " : `${viewsLeft} view(s) left. `}
                Copy what you need now.
              </p>
            </div>
            <ul className="space-y-2">
              {payload.fields.map((f) => {
                const hidden = f.secret && !shown[f.key];
                return (
                  <li key={f.key} className="rounded-2xl border border-zinc-700/60 bg-zinc-950/60 p-3">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">{f.label}</div>
                    <div className="mt-1 flex items-start gap-2">
                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-sm">{hidden ? "••••••••••" : f.value}</div>
                      {f.secret && (
                        <button type="button" onClick={() => setShown((s) => ({ ...s, [f.key]: !s[f.key] }))} aria-label={hidden ? `Show ${f.label}` : `Hide ${f.label}`} className="min-h-9 min-w-9">
                          {hidden ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                        </button>
                      )}
                      <button type="button" onClick={() => void copy(f)} aria-label={`Copy ${f.label}`} className="min-h-9 min-w-9">
                        {copied === f.key ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {message && <p className="text-xs text-amber-400" role="alert">{message}</p>}
            <p className="text-[11px] leading-relaxed text-zinc-400">
              Save it in your own password manager, then close this tab. This page does not keep the secret after you leave it.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
