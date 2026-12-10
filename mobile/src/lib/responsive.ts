/**
 * Pure layout helpers (no React Native imports, so they are unit tested under Node).
 * Breakpoints follow the Material window size classes: compact < 600dp, medium 600-839dp, expanded >= 840dp.
 */
export type WindowClass = "compact" | "medium" | "expanded";

export function windowClass(width: number): WindowClass {
  if (!Number.isFinite(width) || width < 600) return "compact";
  return width < 840 ? "medium" : "expanded";
}

/** Widest a reading column should get: phone UIs must not stretch across a tablet. */
export function contentMaxWidth(cls: WindowClass): number | undefined {
  if (cls === "compact") return undefined;
  return cls === "medium" ? 640 : 760;
}

/** Number of grid columns for cards of at least `minItemWidth` in a container of `width`. */
export function gridColumns(width: number, minItemWidth = 300, gap = 12, padding = 16): number {
  const usable = Math.max(0, width - padding * 2);
  return Math.max(1, Math.floor((usable + gap) / (minItemWidth + gap)));
}

/** Android recommends 48dp touch targets (Apple 44pt). Returns the hitSlop needed to reach `min`. */
export function hitSlopFor(size: number, min = 48): { top: number; bottom: number; left: number; right: number } {
  const pad = Math.max(0, Math.ceil((min - size) / 2));
  return { top: pad, bottom: pad, left: pad, right: pad };
}
