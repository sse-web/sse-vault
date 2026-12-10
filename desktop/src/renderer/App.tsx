import React, { useEffect, useRef, useState } from "react";
import type { ControllerEvent, PublicState } from "../core/controller";
import type { UpdateInfo } from "../core/types";
import type { UiCommand } from "../core/ipc";
import { StepUpProvider, ToastProvider, Button, useToast } from "./ui";
import { LockScreen, SignInScreen } from "./screens";
import { VaultScreen } from "./Vault";
import { Settings } from "./Settings";
import { sse, unwrap } from "./lib";

const LOCK_TEXT: Record<string, string> = {
  inactivity: "Locked after inactivity.",
  sleep: "Locked because the computer slept or the screen locked.",
  minimize: "Locked because the window was minimized.",
  server: "Locked by the server. Enter your PIN again.",
};

function Shell() {
  const toast = useToast();
  const [state, setState] = useState<PublicState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lockedBy, setLockedBy] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [clip, setClip] = useState<{ expiresAt: number | null }>({ expiresAt: null });
  const [now, setNow] = useState(Date.now());
  const [settings, setSettings] = useState(false);
  const commandRef = useRef<(c: UiCommand) => void>(() => {});

  useEffect(() => {
    void unwrap(sse().getState()).then(setState);
    const offEvent = sse().onEvent((e: ControllerEvent) => {
      if (e.type === "state") { setState(e.state); if (e.state.phase === "unlocked") { setLockedBy(null); setNotice(null); } }
      else if (e.type === "locked") { setLockedBy(LOCK_TEXT[e.reason] ?? null); setSettings(false); }
      else if (e.type === "session-ended") setNotice("Your session ended (it may have been signed out from another device). Please sign in again.");
      else if (e.type === "update") setUpdate(e.info);
      else if (e.type === "clipboard") setClip({ expiresAt: e.expiresAt });
    });
    const offCmd = sse().onCommand((c) => (c === "lock" ? void sse().lock() : commandRef.current(c)));
    return () => { offEvent(); offCmd(); };
  }, []);

  // Tell the main process the user is active (auto-lock) - throttled to once per second, never carries content.
  useEffect(() => {
    let last = 0;
    const ping = () => { const t = Date.now(); if (t - last > 1000) { last = t; sse().activity(); } };
    const evs = ["keydown", "mousedown", "mousemove", "wheel", "touchstart"] as const;
    evs.forEach((n) => window.addEventListener(n, ping, { passive: true }));
    return () => evs.forEach((n) => window.removeEventListener(n, ping));
  }, []);

  useEffect(() => { if (!clip.expiresAt) return; const iv = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(iv); }, [clip.expiresAt]);

  if (!state) return <main className="center"><p className="muted">Starting…</p></main>;
  const clipLeft = clip.expiresAt ? Math.max(0, Math.ceil((clip.expiresAt - now) / 1000)) : 0;

  return (
    <div className="app">
      {update && (
        <div className="banner" role="status">
          <span>SSE Vault {update.version} is available.</span>
          <span className="row">
            <Button onClick={() => void unwrap(sse().openUpdate(false)).catch((e) => toast(e.message))}>What's new</Button>
            {update.downloadUrl && <Button variant="primary" onClick={() => void unwrap(sse().openUpdate(true)).catch((e) => toast(e.message))}>Download</Button>}
            <Button className="icon" aria-label="Dismiss" onClick={() => setUpdate(null)}>✕</Button>
          </span>
        </div>
      )}
      {state.phase === "signed-out" && <SignInScreen notice={notice} />}
      {state.phase === "locked" && <LockScreen state={state} lockedBy={lockedBy} />}
      {state.phase === "unlocked" && (
        <>
          <header className="topbar">
            <span className="brand">🔐 SSE Vault</span>
            <span className="row">
              {clipLeft > 0 && <span className="chip" role="status">Clipboard clears in {clipLeft}s <button className="link" onClick={() => void unwrap(sse().lock())}>(lock now)</button></span>}
              <Button onClick={() => setSettings(true)} aria-label="Settings">⚙ Settings</Button>
              <Button onClick={() => void unwrap(sse().lock())} aria-label="Lock vault">🔒 Lock</Button>
            </span>
          </header>
          <VaultScreen onOpenSettings={() => setSettings(true)} commandRef={commandRef} />
          {settings && <Settings state={state} onClose={() => setSettings(false)} />}
        </>
      )}
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <StepUpProvider>
        <Shell />
      </StepUpProvider>
    </ToastProvider>
  );
}
