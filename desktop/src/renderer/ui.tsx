import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { UiError, errMessage, sse, unwrap } from "./lib";

/* ---------- toast ---------- */
const ToastCtx = createContext<(m: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [msg, setMsg] = useState<string | null>(null);
  const t = useRef<number | undefined>(undefined);
  const show = useCallback((m: string) => {
    setMsg(m);
    window.clearTimeout(t.current);
    t.current = window.setTimeout(() => setMsg(null), 3500);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div className="toast" role="status" aria-live="polite">{msg}</div>
    </ToastCtx.Provider>
  );
}

/* ---------- basic controls ---------- */
export function Button(p: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger" }) {
  const { variant = "ghost", className = "", ...rest } = p;
  return <button {...rest} className={`btn ${variant} ${className}`} />;
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function PinInput({ value, onChange, onEnter, autoFocus, label = "Vault PIN" }: { value: string; onChange: (v: string) => void; onEnter?: () => void; autoFocus?: boolean; label?: string }) {
  return (
    <input
      className="input pin" type="password" inputMode="numeric" autoComplete="off" maxLength={6} placeholder="••••••" value={value}
      aria-label={label} autoFocus={autoFocus}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
      onKeyDown={(e) => e.key === "Enter" && onEnter?.()}
    />
  );
}

/* ---------- step-up (PIN re-confirmation for sensitive actions) ---------- */
type StepUpFn = <T>(action: () => Promise<T>) => Promise<T>;
const StepUpCtx = createContext<StepUpFn>((a) => a());
export const useStepUp = () => useContext(StepUpCtx);

export function StepUpProvider({ children }: { children: React.ReactNode }) {
  const [ask, setAsk] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null);
  const withStepUp: StepUpFn = useCallback(async (action) => {
    try {
      return await action();
    } catch (e) {
      if (!(e instanceof UiError) || e.code !== "STEP_UP_REQUIRED") throw e;
      await new Promise<void>((resolve, reject) => setAsk({ resolve, reject }));
      return action();
    }
  }, []);
  return (
    <StepUpCtx.Provider value={withStepUp}>
      {children}
      {ask && <StepUpDialog onDone={() => { ask.resolve(); setAsk(null); }} onCancel={() => { ask.reject(new UiError("CANCELLED", "Cancelled.")); setAsk(null); }} />}
    </StepUpCtx.Provider>
  );
}

function StepUpDialog({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (pin.length !== 6 || busy) return;
    setBusy(true); setErr("");
    try { await unwrap(sse().stepUp(pin)); onDone(); } catch (e) { setErr(errMessage(e)); setPin(""); setBusy(false); }
  };
  return (
    <Modal title="Confirm it's you" onClose={onCancel}>
      <p className="muted">This action is sensitive. Enter your vault PIN to continue.</p>
      <PinInput value={pin} onChange={setPin} onEnter={submit} autoFocus />
      {err && <p className="error" role="alert">{err}</p>}
      <div className="row end"><Button onClick={onCancel}>Cancel</Button><Button variant="primary" disabled={pin.length !== 6 || busy} onClick={submit}>Confirm</Button></div>
    </Modal>
  );
}
