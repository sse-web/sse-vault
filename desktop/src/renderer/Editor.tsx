import React, { useEffect, useState } from "react";
import type { ListItem } from "../core/types";
import { Button, Modal } from "./ui";
import { errMessage, generatePassword, sse, unwrap } from "./lib";

const CATEGORIES = ["personal", "work", "dev", "gaming", "finance", "social", "other"];

export function Editor({ item, onClose, onSaved }: { item: ListItem | null; onClose: () => void; onSaved: (id: string) => void }) {
  const editing = Boolean(item);
  const [f, setF] = useState({
    label: item?.label ?? "", url: item?.url ?? "", username: item?.username ?? "", email: item?.email ?? "",
    password: "", totpSecret: "", notes: "", category: item?.category ?? "personal", favorite: item?.favorite ?? false,
  });
  const [origNotes, setOrigNotes] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  // Existing notes are fetched only now, because the user chose to edit this entry.
  useEffect(() => {
    if (!item || !item.hasNotes) return;
    unwrap(sse().reveal(item.id, "notes")).then((n) => { setOrigNotes(n); setF((x) => ({ ...x, notes: n })); }).catch(() => {});
  }, [item]);

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    setBusy(true); setErr("");
    try {
      const body: Record<string, unknown> = { label: f.label, url: f.url, username: f.username, email: f.email, category: f.category, favorite: f.favorite };
      if (f.password) body.password = f.password; // blank = keep the current password
      if (f.totpSecret) body.totpSecret = f.totpSecret;
      if (!editing || f.notes !== origNotes) body.notes = f.notes;
      const saved = editing ? await unwrap(sse().update(item!.id, body)) : await unwrap(sse().create(body));
      onSaved(saved.id);
    } catch (e) {
      setErr(errMessage(e)); setBusy(false);
    }
  };

  return (
    <Modal title={editing ? "Edit entry" : "New entry"} onClose={onClose} wide>
      <div className="form">
        <label>Name<input className="input" value={f.label} onChange={(e) => set("label", e.target.value)} autoFocus maxLength={120} /></label>
        <label>Website<input className="input" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="example.com" /></label>
        <div className="grid2">
          <label>Username<input className="input" value={f.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" /></label>
          <label>Email<input className="input" value={f.email} onChange={(e) => set("email", e.target.value)} autoComplete="off" /></label>
        </div>
        <label>Password
          <div className="row">
            <input className="input grow" type={showPw ? "text" : "password"} value={f.password} autoComplete="new-password"
              placeholder={editing && item?.hasPassword ? "Leave blank to keep the current password" : ""} onChange={(e) => set("password", e.target.value)} />
            <Button type="button" onClick={() => setShowPw((s) => !s)}>{showPw ? "Hide" : "Show"}</Button>
            <Button type="button" onClick={() => { set("password", generatePassword(20)); setShowPw(true); }}>Generate</Button>
          </div>
        </label>
        <label>One-time code secret (optional)<input className="input" value={f.totpSecret} autoComplete="off" onChange={(e) => set("totpSecret", e.target.value)} placeholder={editing && item?.hasTotp ? "Leave blank to keep the current secret" : "Base32 secret or otpauth:// link"} /></label>
        <label>Notes<textarea className="input" rows={4} value={f.notes} onChange={(e) => set("notes", e.target.value)} maxLength={20000} /></label>
        <div className="grid2">
          <label>Category<select className="input" value={f.category} onChange={(e) => set("category", e.target.value as typeof f.category)}>{CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
          <label className="check"><input type="checkbox" checked={f.favorite} onChange={(e) => set("favorite", e.target.checked)} /> Favourite</label>
        </div>
        {err && <p className="error" role="alert">{err}</p>}
        <div className="row end"><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save} disabled={busy || (!f.label && !f.url)}>{busy ? "Saving…" : "Save"}</Button></div>
      </div>
    </Modal>
  );
}
