"use client";

import { Fragment, useMemo } from "react";
import { Check, Square } from "lucide-react";
import { parseMarkdownLite, type Block, type Inline } from "@/lib/markdown-lite";

function renderInline(nodes: Inline[], keyPrefix = "i"): React.ReactNode {
  return nodes.map((n, i) => {
    const key = `${keyPrefix}${i}`;
    switch (n.t) {
      case "text":
        return <Fragment key={key}>{n.v}</Fragment>;
      case "bold":
        return <strong key={key}>{renderInline(n.c, key)}</strong>;
      case "italic":
        return <em key={key}>{renderInline(n.c, key)}</em>;
      case "code":
        return <code key={key} className="rounded bg-zinc-500/20 px-1 font-mono text-[0.9em]">{n.v}</code>;
      case "link":
        return (
          <a key={key} href={n.href} target="_blank" rel="noopener noreferrer nofollow" className="text-amber-500 underline">
            {renderInline(n.c, key)}
          </a>
        );
    }
  });
}

function renderBlock(b: Block, i: number): React.ReactNode {
  switch (b.t) {
    case "heading": {
      const cls = b.level === 1 ? "text-base font-black" : b.level === 2 ? "text-sm font-extrabold" : "text-xs font-extrabold uppercase tracking-wide";
      return <div key={i} role="heading" aria-level={b.level} className={`${cls} mt-2`}>{renderInline(b.c)}</div>;
    }
    case "p":
      return <p key={i} className="leading-relaxed">{renderInline(b.c)}</p>;
    case "ul":
      return <ul key={i} className="list-disc space-y-0.5 pl-5">{b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}</ul>;
    case "ol":
      return <ol key={i} className="list-decimal space-y-0.5 pl-5">{b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}</ol>;
    case "checklist":
      return (
        <ul key={i} className="space-y-1">
          {b.items.map((it, j) => (
            <li key={j} className="flex items-start gap-2">
              {it.checked ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" aria-label="done" /> : <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-400" aria-label="to do" />}
              <span className={it.checked ? "line-through opacity-60" : ""}>{renderInline(it.c)}</span>
            </li>
          ))}
        </ul>
      );
    case "quote":
      return <blockquote key={i} className="border-l-2 border-amber-500/60 pl-3 italic opacity-90">{renderInline(b.c)}</blockquote>;
    case "code":
      return <pre key={i} className="overflow-x-auto rounded-lg bg-zinc-500/15 p-2.5 font-mono text-[11px]">{b.v}</pre>;
    case "hr":
      return <hr key={i} className="border-zinc-500/30" />;
  }
}

/** Renders a secure note. Built from an AST: no HTML is ever injected. */
export function MarkdownView({ source, className }: { source: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdownLite(source), [source]);
  return <div className={`space-y-2 text-xs ${className ?? ""}`}>{blocks.map(renderBlock)}</div>;
}
