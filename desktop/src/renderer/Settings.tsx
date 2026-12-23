import React, { useCallback, useEffect, useState } from "react";
import type { PublicState } from "../core/controller";
import type { DesktopConfig, DeviceSession, SecurityStatus } from "../core/types";
import { Button, Modal, useStepUp, useToast } from "./ui";
import { errMessage, sse, unwrap } from "./lib";

const LOCK_OPTIONS = [1, 2, 5, 10, 15, 30, 60, 120, 240];
const CLIP_OPTIONS = [10, 20, 30, 60, 120, 300];
const STEP_OPTIONS = [1, 2, 5, 10, 30];

export function Settings({ state, onClose }: { state: PublicState; onClose: () => void }) {
  const cfg = state.config;
  const toast = useToast();
  const withStepUp = useStepUp();
  const [status, setStatus] = useState<(SecurityStatus & { appVersion: string; platform: string }) | null>(null);
  const [panel, setPanel] = useState<null | "devices" | "export">(null);
  useEffect(() => { unwrap(sse().securityStatus()).then(setStatus).catch(() => {}); }, [state.sessionPersisted]);

  const change = async (patch: Partial<DesktopConfig>) => {
    try { await withStepUp(() => unwrap(sse().updateConfig(patch))); }
    catch (e) { if ((e as { code?: string }).code !== "CANCELLED") toast(errMessage(e)); }
  };
  const num = (k: "autoLockMinutes" | "clipboardClearSeconds" | "stepUpMinutes") => (e: React.ChangeEvent<HTMLSelectElement>) => void change({ [k]: Number(e.target.value) });
  const toggle = (k: keyof DesktopConfig) => (e: React.ChangeEvent<HTMLInputElement>) => void change({ [k]: e.target.checked });
  const opts = (list: number[], cur: number, unit: string) => (list.includes(cur) ? list : [...list, cur].sort((a, b) => a - b)).map((v) => <option key={v} value={v}>{v} {unit}{v === 1 ? "" : "s"}</option>);

  return (
    <Modal title="Settings" onClose={onClose} wide>
      <div className="settings">
        <h3>Security</h3>
        <label className="srow">Lock after inactivity<select className="input" value={cfg.autoLockMinutes} onChange={num("autoLockMinutes")}>{opts(LOCK_OPTIONS, cfg.autoLockMinutes, "minute")}</select></label>
        <label className="srow">Clear clipboard after<select className="input" value={cfg.clipboardClearSeconds} onChange={num("clipboardClearSeconds")}>{opts(CLIP_OPTIONS, cfg.clipboardClearSeconds, "second")}</select></label>
        <label className="srow">Ask for PIN again for sensitive actions after<select className="input" value={cfg.stepUpMinutes} onChange={num("stepUpMinutes")}>{opts(STEP_OPTIONS, cfg.stepUpMinutes, "minute")}</select></label>
        <label className="srow check"><input type="checkbox" checked={cfg.lockOnSleep} onChange={toggle("lockOnSleep")} /> Lock when the computer sleeps or the screen locks</label>
        <label className="srow check"><input type="checkbox" checked={cfg.lockOnMinimize} onChange={toggle("lockOnMinimize")} /> Lock when the window is minimized or hidden</label>
        <label className="srow check"><input type="checkbox" checked={cfg.hideFromScreenCapture} onChange={toggle("hideFromScreenCapture")} /> Hide the window from screenshots and screen sharing</label>
        <p className="muted small">Making these settings weaker asks for your PIN. {status && (status.persistence.available ? `Your sign-in is kept in the operating system's secure storage${status.persistence.backend && status.persistence.backend !== "not_used" ? ` (${status.persistence.backend})` : ""}.` : `Your sign-in is NOT saved on this computer: ${status.persistence.reason}`)}</p>

        <h3>General</h3>
        <label className="srow">Theme<select className="input" value={cfg.theme} onChange={(e) => void change({ theme: e.target.value as DesktopConfig["theme"] })}><option value="system">Match system</option><option value="dark">Dark</option><option value="light">Light</option></select></label>
        <label className="srow check"><input type="checkbox" checked={cfg.minimizeToTray} onChange={toggle("minimizeToTray")} /> Keep running in the tray when the window is closed</label>
        <label className="srow check"><input type="checkbox" checked={cfg.startMinimized} onChange={toggle("startMinimized")} /> Start minimized (needs the tray)</label>
        <label className="srow check"><input type="checkbox" checked={cfg.launchAtLogin} onChange={toggle("launchAtLogin")} /> Start when I sign in to my computer (Windows and macOS)</label>
        <label className="srow check"><input type="checkbox" checked={cfg.globalShortcutEnabled} onChange={toggle("globalShortcutEnabled")} /> Global shortcut to show SSE Vault: Ctrl/⌘ + Shift + Space</label>
        <label className="srow check"><input type="checkbox" checked={cfg.checkUpdates} onChange={toggle("checkUpdates")} /> Check for updates</label>

        <h3>Account</h3>
        <p className="muted small">{state.user?.name} · {state.user?.email}</p>
        <div className="row wrap">
          <Button onClick={() => setPanel("devices")}>Devices &amp; sessions</Button>
          <Button onClick={() => setPanel("export")}>Export vault…</Button>
          <Button variant="danger" onClick={() => void unwrap(sse().signOut()).then(onClose)}>Sign out of this computer</Button>
        </div>
        <p className="muted small">SSE Vault desktop {status?.appVersion} · {status?.platform}</p>
      </div>
      {panel === "devices" && <Devices onClose={() => setPanel(null)} />}
      {panel === "export" && <ExportDialog onClose={() => setPanel(null)} />}
    </Modal>
  );
}

function Devices({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const withStepUp = useStepUp();
  const [data, setData] = useState<{ sessions: DeviceSession[]; currentSessionId: string | null } | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => unwrap(sse().devices()).then(setData).catch((e) => setErr(errMessage(e))), []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    try { await withStepUp(fn); toast(done); await load(); } catch (e) { if ((e as { code?: string }).code !== "CANCELLED") toast(errMessage(e)); }
  };
  const active = (data?.sessions ?? []).filter((s) => s.status === "active");
  return (
    <Modal title="Devices & sessions" onClose={onClose} wide>
      {err && <p className="error">{err}</p>}
      {!data && !err && <p className="muted">Loading…</p>}
      <ul className="devices">
        {active.map((s) => (
          <li key={s.id}>
            <div><strong>{s.deviceName}</strong>{s.current && <span className="badge">This computer</span>}<br /><small className="muted">{s.client === "desktop" ? "Desktop app" : s.client === "native" ? "Mobile app" : "Web"} · last active {new Date(s.lastActiveAt).toLocaleString()}</small></div>
            <Button variant="danger" onClick={() => void run(() => unwrap(sse().revokeDevice(s.id)), s.current ? "Signed out" : "Device signed out")}>{s.current ? "Sign out" : "Revoke"}</Button>
          </li>
        ))}
      </ul>
      {active.length > 1 && <div className="row end"><Button variant="danger" onClick={() => void run(() => unwrap(sse().revokeOthers()), "Other devices signed out")}>Sign out all other devices</Button></div>}
    </Modal>
  );
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const withStepUp = useStepUp();
  const [kind, setKind] = useState<"encrypted" | "json" | "csv">("encrypted");
  const [pass, setPass] = useState("");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const plain = kind !== "encrypted";
  const ready = plain ? ack : pass.length >= 12;
  const go = async () => {
    setBusy(true);
    try {
      const r = await withStepUp(() => unwrap(sse().exportSave(kind, plain ? undefined : pass)));
      if (r.saved) { toast("Export saved"); onClose(); } else setBusy(false);
    } catch (e) { if ((e as { code?: string }).code !== "CANCELLED") toast(errMessage(e)); setBusy(false); }
  };
  return (
    <Modal title="Export vault" onClose={onClose}>
      <label className="srow">Format<select className="input" value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setAck(false); }}><option value="encrypted">Encrypted backup (recommended)</option><option value="json">Plain JSON</option><option value="csv">Plain CSV</option></select></label>
      {plain ? (
        <>
          <p className="error">This file contains ALL your passwords in readable text. Anyone who gets it can read them. Delete it as soon as you have used it.</p>
          <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand the risk</label>
        </>
      ) : (
        <label className="srow">Passphrase (12+ characters)<input className="input" type="password" value={pass} autoComplete="new-password" onChange={(e) => setPass(e.target.value)} /></label>
      )}
      <div className="row end"><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!ready || busy} onClick={go}>Choose location…</Button></div>
    </Modal>
  );
}
