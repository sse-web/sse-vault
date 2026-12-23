/**
 * Minimal, SAFE Markdown subset for secure notes.
 *
 * Output is a plain AST (never HTML), so renderers build elements/Text nodes
 * themselves and nothing from a note can inject markup or script. Supported:
 * headings (#..###), paragraphs, bold, italic, inline code, code blocks,
 * links (http/https/mailto only), bullet / numbered lists, checklists
 * (- [ ] / - [x]), block quotes and horizontal rules.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "bold"; c: Inline[] }
  | { t: "italic"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "heading"; level: 1 | 2 | 3; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; items: Inline[][] }
  | { t: "checklist"; items: Array<{ checked: boolean; c: Inline[] }> }
  | { t: "quote"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "hr" };

const SAFE_LINK = /^(https?:\/\/|mailto:)[^\s<>"']+$/i;
export const MAX_NOTE_RENDER_CHARS = 20_000;

export function isSafeLink(href: string): boolean {
  return SAFE_LINK.test(href.trim());
}

export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
  };
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^`([^`\n]+)`/))) {
      flush();
      out.push({ t: "code", v: m[1] });
      i += m[0].length;
    } else if (depth < 3 && (m = rest.match(/^\*\*([^\n]+?)\*\*/))) {
      flush();
      out.push({ t: "bold", c: parseInline(m[1], depth + 1) });
      i += m[0].length;
    } else if (depth < 3 && (m = rest.match(/^(?:\*([^*\n]+)\*|_([^_\n]+)_)/))) {
      flush();
      out.push({ t: "italic", c: parseInline(m[1] ?? m[2], depth + 1) });
      i += m[0].length;
    } else if (depth < 3 && (m = rest.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/))) {
      if (isSafeLink(m[2])) {
        flush();
        out.push({ t: "link", href: m[2], c: parseInline(m[1], depth + 1) });
      } else {
        // unsafe scheme (javascript:, data:, ...): keep the text, drop the link
        flush();
        out.push({ t: "text", v: m[1] });
      }
      i += m[0].length;
    } else {
      buf += src[i];
      i += 1;
    }
  }
  flush();
  return out;
}

export function parseMarkdownLite(source: string): Block[] {
  const lines = source.slice(0, MAX_NOTE_RENDER_CHARS).replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push({ t: "p", c: parseInline(para.join(" ")) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      blocks.push({ t: "code", v: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(#{1,3})\s+(.+)$/))) {
      flushPara();
      blocks.push({ t: "heading", level: m[1].length as 1 | 2 | 3, c: parseInline(m[2].trim()) });
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flushPara();
      blocks.push({ t: "hr" });
    } else if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(line)) {
      flushPara();
      const items: Array<{ checked: boolean; c: Inline[] }> = [];
      while (i < lines.length && (m = lines[i].match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/))) {
        items.push({ checked: m[1].toLowerCase() === "x", c: parseInline(m[2]) });
        i += 1;
      }
      i -= 1;
      blocks.push({ t: "checklist", items });
    } else if (/^\s*[-*]\s+/.test(line)) {
      flushPara();
      const items: Inline[][] = [];
      while (i < lines.length && (m = lines[i].match(/^\s*[-*]\s+(.*)$/)) && !/^\s*[-*]\s+\[[ xX]\]\s/.test(lines[i])) {
        items.push(parseInline(m[1]));
        i += 1;
      }
      i -= 1;
      blocks.push({ t: "ul", items });
    } else if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara();
      const items: Inline[][] = [];
      while (i < lines.length && (m = lines[i].match(/^\s*\d+[.)]\s+(.*)$/))) {
        items.push(parseInline(m[1]));
        i += 1;
      }
      i -= 1;
      blocks.push({ t: "ol", items });
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      flushPara();
      const q: string[] = [m[1]];
      while (i + 1 < lines.length && (m = lines[i + 1].match(/^>\s?(.*)$/))) {
        q.push(m[1]);
        i += 1;
      }
      blocks.push({ t: "quote", c: parseInline(q.join(" ")) });
    } else {
      para.push(line.trim());
    }
  }
  flushPara();
  return blocks;
}

/** Plain-text version for search / previews (no markers). */
export function markdownToPlain(source: string): string {
  const inline = (nodes: Inline[]): string =>
    nodes.map((n) => (n.t === "text" || n.t === "code" ? n.v : inline(n.c))).join("");
  return parseMarkdownLite(source)
    .map((b) => {
      switch (b.t) {
        case "heading":
        case "p":
        case "quote":
          return inline(b.c);
        case "ul":
        case "ol":
          return b.items.map(inline).join(" ");
        case "checklist":
          return b.items.map((x) => inline(x.c)).join(" ");
        case "code":
          return b.v;
        default:
          return "";
      }
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
