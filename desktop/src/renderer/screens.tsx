import React, { useState } from "react";
import type { PublicState } from "../core/controller";
import { Button, PinInput } from "./ui";
import { errMessage, sse, unwrap } from "./lib";

export function SignInScreen({ notice }: { notice: string | null }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    setBusy(true); setErr("");
    try { await unwrap(sse().signIn()); } catch (e) { setErr(errMessage(e)); } finally { setBusy(false); }
  };
  return (
    <main className="center">
      <div className="card narrow">
        <div className="logo" aria-hidden>🔐</div>
        <h1>SSE Vault</h1>
        <p className="muted">Sign in with your SSE Accounts. A browser window opens for the sign-in; this app never sees your account password.</p>
        {notice && <p className="notice" role="status">{notice}</p>}
        <Button variant="primary" className="wide" onClick={go} disabled={busy} autoFocus>{busy ? "Waiting for the browser…" : "Sign in with SSE Accounts"}</Button>
        {busy && <Button className="wide" onClick={() => void sse().cancelSignIn()}>Cancel</Button>}
        {err && <p className="error" role="alert">{err}</p>}
      </div>
    </main>
  );
}

export function LockScreen({ state, lockedBy }: { state: PublicState; lockedBy: string | null }) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async () => {
    if (pin.length !== 6 || busy) return;
    setBusy(true); setErr("");
    try { await unwrap(sse().unlock(pin)); } catch (e) { setErr(errMessage(e)); setPin(""); } finally { setBusy(false); }
  };
  return (
    <main className="center">
      <div className="card narrow">
        <div className="logo" aria-hidden>🔒</div>
        <h1>Vault locked</h1>
        {state.user && <p className="muted">{state.user.name} · {state.user.email}</p>}
        {lockedBy && <p className="notice" role="status">{lockedBy}</p>}
        {state.offline && <p className="notice" role="status">Can't reach the vault server. Check your connection, then enter your PIN to try again.</p>}
        {state.needsPinSetup ? (
          <p className="error">Create your vault PIN in the SSE Vault web or mobile app first, then come back.</p>
        ) : (
          <>
            <PinInput value={pin} onChange={setPin} onEnter={submit} autoFocus />
            <Button variant="primary" className="wide" onClick={submit} disabled={pin.length !== 6 || busy}>{busy ? "Unlocking…" : "Unlock"}</Button>
          </>
        )}
        {err && <p className="error" role="alert">{err}</p>}
        <Button className="link" onClick={() => void sse().signOut()}>Sign out</Button>
      </div>
    </main>
  );
}
