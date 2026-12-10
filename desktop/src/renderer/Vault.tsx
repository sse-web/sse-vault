import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CopyField, ListItem } from "../core/types";
import type { UiCommand } from "../core/ipc";
import { Button } from "./ui";
import { useToast } from "./ui";
import { Editor } from "./Editor";
import { errMessage, sse, unwrap } from "./lib";

type Filter = "all" | "favorites" | "archived";
const REVEAL_MS = 15_000;

export function VaultScreen({ onOpenSettings, commandRef }: { onOpenSettings: () => void; commandRef: React.MutableRefObject<(c: UiCommand) => void> }) {
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [items, setItems] = useState<ListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ item: ListItem | null } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const rows = await unwrap(sse().list(query, filter === "archived"));
      setItems(filter === "favorites" ? rows.filter((r) => r.favorite) : rows);
      setError("");
    } catch (e) { setError(errMessage(e)); } finally { setLoading(false); }
  }, [query, filter]);

  useEffect(() => { const t = setTimeout(load, 100); return () => clearTimeout(t); }, [load]);
  useEffect(() => sse().onEvent((e) => e.type === "vault-changed" && void load()), [load]);
  useEffect(() => { if (selected && !items.some((i) => i.id === selected)) setSelected(items[0]?.id ?? null); }, [items, selected]);
  useEffect(() => { if (!selected && items.length) setSelected(items[0].id); }, [items, selected]);

  const current = useMemo(() => items.find((i) => i.id === selected) ?? null, [items, selected]);

  const copy = useCallback(async (id: string, field: CopyField, label: string) => {
    try {
      const r = await unwrap(sse().copy(id, field));
      toast(`${label} copied. Clipboard clears in ${r.seconds}s.`);
    } catch (e) { toast(errMessage(e)); }
  }, [toast]);

  // Native menu accelerators arrive here.
  commandRef.current = (c) => {
    if (c === "new-entry") setEditor({ item: null });
    else if (c === "find") { searchRef.current?.focus(); searchRef.current?.select(); }
    else if (c === "settings") onOpenSettings();
    else if (!current) return;
    else if (c === "copy-password") void copy(current.id, "password", "Password");
    else if (c === "copy-username") void copy(current.id, current.username ? "username" : "email", "Username");
    else if (c === "copy-totp") void copy(current.id, "totp", "One-time code");
    else if (c === "open-website") void unwrap(sse().openUrl(current.id)).catch((e) => toast(errMessage(e)));
  };

  const onListKey = (e: React.KeyboardEvent) => {
    const idx = items.findIndex((i) => i.id === selected);
    if (e.key === "ArrowDown") { e.preventDefault(); setSelected(items[Math.min(items.length - 1, idx + 1)]?.id ?? null); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSelected(items[Math.max(0, idx - 1)]?.id ?? null); }
    else if (e.key === "Enter" && current) { e.preventDefault(); void copy(current.id, "password", "Password"); }
    else if (e.key === "Escape") { setQuery(""); }
  };

  return (
    <div className="vault">
      <aside className="sidebar" onKeyDown={onListKey}>
        <div className="search-row">
          <input ref={searchRef} className="input" type="search" placeholder="Search vault…  (Ctrl/⌘ F)" aria-label="Search vault" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
          <Button variant="primary" onClick={() => setEditor({ item: null })} aria-label="New entry" title="New entry (Ctrl/⌘ N)">＋</Button>
        </div>
        <div className="tabs" role="tablist">
          {(["all", "favorites", "archived"] as Filter[]).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? "tab on" : "tab"} onClick={() => setFilter(f)}>{f[0].toUpperCase() + f.slice(1)}</button>
          ))}
        </div>
        <ul className="list" role="listbox" aria-label="Vault entries" tabIndex={0}>
          {loading && <li className="empty">Loading…</li>}
          {!loading && error && <li className="empty error">{error} <Button onClick={() => void load()}>Retry</Button></li>}
          {!loading && !error && items.length === 0 && <li className="empty">{query ? "No matches." : "Nothing here yet."}</li>}
          {items.slice(0, 500).map((i) => (
            <li key={i.id} role="option" aria-selected={i.id === selected} className={i.id === selected ? "item on" : "item"} onClick={() => setSelected(i.id)} onDoubleClick={() => void copy(i.id, "password", "Password")}>
              <span className="avatar" aria-hidden>{(i.label || "?")[0].toUpperCase()}</span>
              <span className="meta"><strong>{i.favorite ? "★ " : ""}{i.label}</strong><small>{i.username || i.email || i.domainKey}</small></span>
            </li>
          ))}
        </ul>
        <div className="foot muted">{items.length} {items.length === 1 ? "entry" : "entries"}</div>
      </aside>
      <section className="detail">
        {current ? <Detail key={current.id} item={current} copy={copy} onEdit={() => setEditor({ item: current })} /> : <div className="empty-detail muted">Select an entry</div>}
      </section>
      {editor && <Editor item={editor.item} onClose={() => setEditor(null)} onSaved={(id) => { setEditor(null); setSelected(id); toast("Saved"); void load(); }} />}
    </div>
  );
}

type CopyFn = (id: string, field: CopyField, label: string) => Promise<void>;

function Detail({ item, copy, onEdit }: { item: ListItem; copy: CopyFn; onEdit: () => void }) {
  const toast = useToast();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const act = async (fn: () => Promise<unknown>, done: string) => { try { await fn(); toast(done); } catch (e) { toast(errMessage(e)); } };
  return (
    <div className="detail-inner">
      <header className="detail-head">
        <div><h2>{item.label}</h2>{item.url && <button className="link" onClick={() => void act(() => unwrap(sse().openUrl(item.id)), "Opened in your browser")}>{item.domainKey || item.url} ↗</button>}</div>
        <div className="row">
          <Button onClick={() => void act(() => unwrap(sse().update(item.id, { favorite: !item.favorite })), item.favorite ? "Removed from favourites" : "Added to favourites")}>{item.favorite ? "★" : "☆"}</Button>
          <Button onClick={onEdit}>Edit</Button>
        </div>
      </header>

      {item.entryType === "card" && <p className="notice">Card and wallet details are not shown in the desktop app. Open this entry in the web or mobile app.</p>}
      {item.username && <Field label="Username" value={item.username} onCopy={() => void copy(item.id, "username", "Username")} />}
      {item.email && <Field label="Email" value={item.email} onCopy={() => void copy(item.id, "email", "Email")} />}
      {item.hasPassword && <SecretField id={item.id} field="password" label="Password" onCopy={() => void copy(item.id, "password", "Password")} />}
      {item.hasTotp && <Totp id={item.id} onCopy={() => void copy(item.id, "totp", "One-time code")} />}
      {item.customFields.map((f, n) => f.hidden ? <SecretField key={f.id} id={item.id} field={`custom:${n}`} label={f.label} onCopy={() => void copy(item.id, `custom:${n}` as CopyField, f.label)} /> : <Field key={f.id} label={f.label} value={f.value ?? ""} onCopy={() => void copy(item.id, `custom:${n}`, f.label)} />)}
      {item.hasNotes && <SecretField id={item.id} field="notes" label="Notes" multiline />}
      {item.hasPasskey && <p className="muted">This site also has a passkey saved (use it from your phone or browser).</p>}

      <footer className="detail-foot">
        <small className="muted">Updated {new Date(item.updatedAt).toLocaleString()}</small>
        <div className="row">
          <Button onClick={() => void act(() => unwrap(sse().archive(item.id, !item.archived)), item.archived ? "Unarchived" : "Archived")}>{item.archived ? "Unarchive" : "Archive"}</Button>
          {confirmDelete
            ? <><Button variant="danger" onClick={() => void act(() => unwrap(sse().trash(item.id)), "Moved to Trash (restorable for 30 days)")}>Confirm delete</Button><Button onClick={() => setConfirmDelete(false)}>Keep</Button></>
            : <Button variant="danger" onClick={() => setConfirmDelete(true)}>Delete</Button>}
        </div>
      </footer>
    </div>
  );
}

function Field({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return (
    <div className="field"><span className="flabel">{label}</span><span className="fvalue">{value}</span><Button onClick={onCopy} aria-label={`Copy ${label}`}>Copy</Button></div>
  );
}

/** A secret is fetched only when "Show" is pressed, displayed for a short time, then dropped from memory. */
function SecretField({ id, field, label, onCopy, multiline }: { id: string; field: string; label: string; onCopy?: () => void; multiline?: boolean }) {
  const [value, setValue] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const hide = useCallback(() => { window.clearTimeout(timer.current); setValue(null); }, []);
  useEffect(() => hide, [hide, id]);
  useEffect(() => sse().onEvent((e) => (e.type === "locked" || e.type === "session-ended") && hide()), [hide]);
  const show = async () => {
    try { setValue(await unwrap(sse().reveal(id, field as CopyField))); timer.current = window.setTimeout(hide, REVEAL_MS); } catch { setValue(null); }
  };
  return (
    <div className="field">
      <span className="flabel">{label}</span>
      <span className={multiline ? "fvalue pre" : "fvalue mono"}>{value ?? "••••••••••"}</span>
      <Button onClick={value === null ? show : hide} aria-label={`${value === null ? "Show" : "Hide"} ${label}`}>{value === null ? "Show" : "Hide"}</Button>
      {onCopy && <Button onClick={onCopy} aria-label={`Copy ${label}`}>Copy</Button>}
    </div>
  );
}

function Totp({ id, onCopy }: { id: string; onCopy: () => void }) {
  const [t, setT] = useState<{ code: string; remainingSec: number } | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => unwrap(sse().totp(id)).then((r) => alive && setT(r)).catch(() => alive && setT(null));
    tick();
    const iv = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(iv); setT(null); };
  }, [id]);
  return (
    <div className="field"><span className="flabel">One-time code</span><span className="fvalue mono">{t ? `${t.code.slice(0, 3)} ${t.code.slice(3)}  ·  ${t.remainingSec}s` : "—"}</span><Button onClick={onCopy} aria-label="Copy one-time code">Copy</Button></div>
  );
}
