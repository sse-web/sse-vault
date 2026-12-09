"use client";

import { useState } from "react";
import { Check, Folder, FolderOpen, FolderPlus, Hash, Pencil, Trash2, X } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { FOLDER_COLORS, MAX_FOLDERS } from "@/lib/organize";

const COLOR_CLASS: Record<string, string> = {
  amber: "text-amber-500", emerald: "text-emerald-500", cyan: "text-cyan-500", violet: "text-violet-500",
  rose: "text-rose-500", sky: "text-sky-500", orange: "text-orange-500", zinc: "text-zinc-400",
};

/**
 * Folder + tag filter row with inline folder management.
 * Deleting a folder NEVER deletes entries: the confirmation says so and the
 * server moves them to "No folder" first.
 */
export function FolderBar() {
  const { folders, refreshFolders, refreshVault, folderFilter, setFolderFilter, tagFilter, setTagFilter, tags, showToast, allItems } = useVault();
  const [managing, setManaging] = useState(false);
  const [newName, setNewName] = useState("");
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unfiled = allItems.filter((i) => !i.folderId).length;

  async function call(url: string, init: RequestInit, okMsg?: string): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setError(j?.error || "That did not work.");
        return false;
      }
      if (okMsg) showToast(okMsg);
      await refreshFolders();
      return true;
    } catch {
      setError("Network error.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const chip = (active: boolean) =>
    `inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[11px] font-bold ${active ? "border-amber-500 bg-amber-500/10 text-amber-500" : "border-zinc-500/30 vault-text-secondary hover:border-amber-500"}`;

  return (
    <section aria-label="Folders and tags" className="space-y-2">
      <div className="no-scrollbar flex items-center gap-2 overflow-x-auto pb-1">
        <button type="button" className={chip(folderFilter === null)} aria-pressed={folderFilter === null} onClick={() => setFolderFilter(null)}>
          <FolderOpen className="h-3.5 w-3.5" /> All folders
        </button>
        {folders.map((f) => (
          <button key={f.id} type="button" className={chip(folderFilter === f.id)} aria-pressed={folderFilter === f.id} onClick={() => setFolderFilter(folderFilter === f.id ? null : f.id)}>
            <Folder className={`h-3.5 w-3.5 ${COLOR_CLASS[f.color] ?? ""}`} /> {f.name} <span className="opacity-60">{f.itemCount}</span>
          </button>
        ))}
        {folders.length > 0 && (
          <button type="button" className={chip(folderFilter === "none")} aria-pressed={folderFilter === "none"} onClick={() => setFolderFilter(folderFilter === "none" ? null : "none")}>
            No folder <span className="opacity-60">{unfiled}</span>
          </button>
        )}
        <button type="button" className={chip(managing)} aria-expanded={managing} onClick={() => setManaging((v) => !v)}>
          <FolderPlus className="h-3.5 w-3.5" /> {managing ? "Done" : "Manage"}
        </button>
      </div>

      {tags.length > 0 && (
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-1" aria-label="Tags">
          <Hash className="h-3.5 w-3.5 shrink-0 vault-text-muted" aria-hidden="true" />
          {tagFilter && (
            <button type="button" className={chip(true)} onClick={() => setTagFilter(null)} aria-label={`Clear tag filter ${tagFilter}`}>
              #{tagFilter} <X className="h-3 w-3" />
            </button>
          )}
          {tags.filter((t) => t.tag !== tagFilter).slice(0, 15).map((t) => (
            <button key={t.tag} type="button" className={chip(false)} onClick={() => setTagFilter(t.tag)}>
              #{t.tag} <span className="opacity-60">{t.count}</span>
            </button>
          ))}
        </div>
      )}

      {managing && (
        <div className="vault-card space-y-3 rounded-2xl p-3.5">
          {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
          <form
            className="flex gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!newName.trim()) return;
              const color = FOLDER_COLORS[folders.length % FOLDER_COLORS.length];
              if (await call("/api/vault/folders", { method: "POST", body: JSON.stringify({ name: newName, color }) }, "Folder created.")) setNewName("");
            }}
          >
            <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={40} placeholder={folders.length >= MAX_FOLDERS ? "Folder limit reached" : "New folder name"} disabled={folders.length >= MAX_FOLDERS} aria-label="New folder name" className="vault-input min-h-10 min-w-0 flex-1 rounded-xl px-3 text-xs" />
            <button type="submit" disabled={busy || !newName.trim()} className="min-h-10 rounded-xl bg-amber-500 px-4 text-xs font-extrabold text-zinc-950 disabled:opacity-50">Add</button>
          </form>
          <ul className="space-y-1.5">
            {folders.map((f) => (
              <li key={f.id} className="vault-inset rounded-xl px-3 py-2 text-xs">
                {renameId === f.id ? (
                  <div className="flex gap-2">
                    <input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} maxLength={40} aria-label="Folder name" className="vault-input min-h-9 min-w-0 flex-1 rounded-lg px-2 text-xs" />
                    <button type="button" aria-label="Save name" disabled={busy || !renameValue.trim()} onClick={async () => { if (await call(`/api/vault/folders/${f.id}`, { method: "PATCH", body: JSON.stringify({ name: renameValue }) }, "Folder renamed.")) setRenameId(null); }} className="min-h-9 min-w-9"><Check className="mx-auto h-4 w-4 text-emerald-500" /></button>
                    <button type="button" aria-label="Cancel rename" onClick={() => setRenameId(null)} className="min-h-9 min-w-9"><X className="mx-auto h-4 w-4" /></button>
                  </div>
                ) : deleteId === f.id ? (
                  <div className="space-y-2">
                    <p className="text-[11px]">
                      Delete the folder <strong>{f.name}</strong>? Your {f.itemCount} {f.itemCount === 1 ? "entry is" : "entries are"} <strong>not deleted</strong>; they move to “No folder”.
                    </p>
                    <div className="flex gap-2">
                      <button type="button" disabled={busy} onClick={async () => { if (await call(`/api/vault/folders/${f.id}`, { method: "DELETE" }, "Folder deleted. Entries were kept.")) { if (folderFilter === f.id) setFolderFilter(null); setDeleteId(null); await refreshVault(); } }} className="min-h-9 rounded-lg bg-rose-500 px-3 text-[11px] font-extrabold text-white disabled:opacity-50">Delete folder only</button>
                      <button type="button" onClick={() => setDeleteId(null)} className="vault-inset min-h-9 rounded-lg px-3 text-[11px] font-bold">Cancel</button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2"><Folder className={`h-3.5 w-3.5 shrink-0 ${COLOR_CLASS[f.color] ?? ""}`} /><span className="truncate font-bold">{f.name}</span><span className="vault-text-muted">{f.itemCount}</span></span>
                    <span className="flex shrink-0">
                      <button type="button" aria-label={`Rename ${f.name}`} onClick={() => { setRenameId(f.id); setRenameValue(f.name); setDeleteId(null); }} className="min-h-9 min-w-9"><Pencil className="mx-auto h-3.5 w-3.5" /></button>
                      <button type="button" aria-label={`Delete ${f.name}`} onClick={() => { setDeleteId(f.id); setRenameId(null); }} className="min-h-9 min-w-9 text-rose-400"><Trash2 className="mx-auto h-3.5 w-3.5" /></button>
                    </span>
                  </div>
                )}
              </li>
            ))}
            {folders.length === 0 && <li className="vault-text-muted text-[11px]">No folders yet. Create one above, then choose it when you add or edit an entry.</li>}
          </ul>
        </div>
      )}
    </section>
  );
}
