import type { ListItem } from "./types";

/**
 * Local, in-memory search over the redacted list. Scoring (higher is better):
 *  name starts with query 100, name contains 70, domain starts/contains 60/45, username/email 40, tag 30, notes-free.
 * Multi-word queries must match every word (each word scored independently, lowest decides rank).
 * Favourites get a small boost; ties sort by name. Passwords/notes are never searched (they are not in ListItem).
 */
export function searchItems(items: ListItem[], query: string): ListItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items].sort(byDefault);
  const scored: Array<{ item: ListItem; score: number }> = [];
  for (const item of items) {
    let total = 0;
    let ok = true;
    for (const w of words) {
      const s = scoreWord(item, w);
      if (s === 0) {
        ok = false;
        break;
      }
      total += s;
    }
    if (ok) scored.push({ item, score: total / words.length + (item.favorite ? 5 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score || byName(a.item, b.item)).map((s) => s.item);
}

function scoreWord(i: ListItem, w: string): number {
  const label = i.label.toLowerCase();
  const app = i.appName.toLowerCase();
  const dom = i.domainKey.toLowerCase();
  if (label.startsWith(w) || app.startsWith(w)) return 100;
  if (label.includes(w) || app.includes(w)) return 70;
  if (dom.startsWith(w)) return 60;
  if (dom.includes(w)) return 45;
  if ((i.username || "").toLowerCase().includes(w) || (i.email || "").toLowerCase().includes(w)) return 40;
  if (i.tags.some((t) => t.toLowerCase().includes(w))) return 30;
  return 0;
}

const byName = (a: ListItem, b: ListItem) => (a.label || a.appName).localeCompare(b.label || b.appName, undefined, { sensitivity: "base" });
const byDefault = (a: ListItem, b: ListItem) => Number(b.favorite) - Number(a.favorite) || byName(a, b);
