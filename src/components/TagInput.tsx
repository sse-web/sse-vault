"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { MAX_TAGS_PER_ITEM, normalizeTag } from "@/lib/organize";

/** Chip input. Enter, comma or Tab adds a tag; Backspace on empty input removes the last one. */
export function TagInput({
  value,
  onChange,
  suggestions = [],
}: {
  value: string[];
  onChange: (tags: string[]) => void;
  suggestions?: string[];
}) {
  const [draft, setDraft] = useState("");

  function commit(raw: string) {
    const t = normalizeTag(raw);
    if (!t || value.includes(t) || value.length >= MAX_TAGS_PER_ITEM) return setDraft("");
    onChange([...value, t]);
    setDraft("");
  }

  const options = suggestions.filter((s) => !value.includes(s) && (!draft || s.includes(normalizeTag(draft)))).slice(0, 6);

  return (
    <div className="space-y-1.5">
      <div className="vault-input flex min-h-10 flex-wrap items-center gap-1.5 rounded-xl px-2.5 py-1.5">
        {value.map((t) => (
          <span key={t} className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold text-amber-500">
            #{t}
            <button type="button" onClick={() => onChange(value.filter((x) => x !== t))} aria-label={`Remove tag ${t}`} className="min-h-5 min-w-5">
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "," || (e.key === "Tab" && draft.trim())) {
              e.preventDefault();
              commit(draft);
            } else if (e.key === "Backspace" && !draft && value.length) {
              onChange(value.slice(0, -1));
            }
          }}
          onBlur={() => draft.trim() && commit(draft)}
          disabled={value.length >= MAX_TAGS_PER_ITEM}
          maxLength={40}
          placeholder={value.length >= MAX_TAGS_PER_ITEM ? "Tag limit reached" : value.length ? "" : "Add tags (Enter)"}
          aria-label="Add a tag"
          className="min-w-[6rem] flex-1 bg-transparent text-xs outline-none"
        />
      </div>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {options.map((s) => (
            <button key={s} type="button" onClick={() => commit(s)} className="rounded-full border border-zinc-500/30 px-2 py-0.5 text-[10px] font-semibold vault-text-muted hover:border-amber-500">
              +{s}
            </button>
          ))}
        </div>
      )}
      <p className="vault-text-muted text-[10px]">Tags and folder names are not encrypted. Do not put secrets in them.</p>
    </div>
  );
}
