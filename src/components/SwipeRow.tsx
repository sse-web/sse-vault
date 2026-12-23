"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, Trash2 } from "lucide-react";
import { useVault } from "@/components/VaultContext";

/** Width (px) of a fully revealed action button. */
const ACTION_W = 92;
/** Drag distance (px) after which the row snaps open to reveal its button. */
const REVEAL_AT = 56;
/** Dragging past this fraction of the row's width runs the action immediately. */
const FULL_RATIO = 0.55;

type Kind = "archive" | "delete";

interface SwipeRowProps {
  children: React.ReactNode;
  /** Swipe right. Omit to disable archiving for this row. */
  onArchive?: () => unknown;
  /** Swipe left. Omit to disable deleting for this row. */
  onDelete?: () => unknown;
  /** Use "Unarchive" on the archive screen. */
  archiveLabel?: string;
  archiveIcon?: "archive" | "restore";
  /** Must match the corner radius of the child card so the actions sit flush. */
  roundedClass?: string;
  className?: string;
}

/**
 * Swipe-to-reveal row. Swipe right = archive, swipe left = delete (to Trash).
 *
 * - Respects the user's preference (Settings → Gestures). When swipe is off, or
 *   neither action is allowed, it renders its children untouched.
 * - Only horizontal gestures are claimed (`touch-action: pan-y`), so normal
 *   vertical scrolling keeps working.
 * - Drags that start on buttons / inputs are ignored, and the click that follows
 *   a drag is swallowed so cards don't navigate by accident.
 */
export function SwipeRow({
  children,
  onArchive,
  onDelete,
  archiveLabel = "Archive",
  archiveIcon = "archive",
  roundedClass = "rounded-3xl",
  className = "",
}: SwipeRowProps) {
  const { swipePrefs } = useVault();
  const canArchive = swipePrefs.enabled && swipePrefs.archive && Boolean(onArchive);
  const canDelete = swipePrefs.enabled && swipePrefs.delete && Boolean(onDelete);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const offsetRef = useRef(0);
  const mountedRef = useRef(true);
  const suppressClickRef = useRef(false);
  const startRef = useRef<{
    x: number;
    y: number;
    id: number;
    base: number;
    mode: "pending" | "drag";
  } | null>(null);

  const [offset, setOffsetState] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);

  const setOffset = useCallback((n: number) => {
    offsetRef.current = n;
    setOffsetState(n);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // If the user turns swipe off while a row is open, close it.
  useEffect(() => {
    if (!canArchive && !canDelete) setOffset(0);
  }, [canArchive, canDelete, setOffset]);

  // Tap anywhere outside an open row to close it.
  const isOpen = offset !== 0 && !dragging;
  useEffect(() => {
    if (!isOpen) return;
    function onDocPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOffset(0);
      }
    }
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => document.removeEventListener("pointerdown", onDocPointerDown);
  }, [isOpen, setOffset]);

  const run = useCallback(
    async (kind: Kind) => {
      const handler = kind === "archive" ? onArchive : onDelete;
      if (!handler || busy) return;
      const width = rootRef.current?.offsetWidth || 320;
      setBusy(true);
      setOffset(kind === "archive" ? width : -width);
      await new Promise((r) => window.setTimeout(r, 170));
      try {
        await handler();
      } finally {
        // If the row is still mounted (cancelled confirm / failed request), snap back.
        if (mountedRef.current) {
          setOffset(0);
          setBusy(false);
        }
      }
    },
    [busy, onArchive, onDelete, setOffset]
  );

  if (!canArchive && !canDelete) {
    return <div className={`h-full min-w-0 ${className}`}>{children}</div>;
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (busy) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input, select, textarea, label, [data-no-swipe]")) {
      return;
    }
    startRef.current = {
      x: e.clientX,
      y: e.clientY,
      id: e.pointerId,
      base: offsetRef.current,
      mode: "pending",
    };
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const s = startRef.current;
    if (!s || e.pointerId !== s.id) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;

    if (s.mode === "pending") {
      // Vertical intent: let the page scroll, stop tracking.
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        startRef.current = null;
        return;
      }
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        s.mode = "drag";
        setDragging(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* not fatal */
        }
      } else {
        return;
      }
    }

    const width = rootRef.current?.offsetWidth || 320;
    let next = s.base + dx;
    if (!canArchive) next = Math.min(next, 0);
    if (!canDelete) next = Math.max(next, 0);
    next = Math.max(-width, Math.min(width, next));
    setOffset(next);
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    const s = startRef.current;
    if (!s || e.pointerId !== s.id) return;
    startRef.current = null;
    if (s.mode !== "drag") return;

    setDragging(false);
    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 60);

    const width = rootRef.current?.offsetWidth || 320;
    const o = offsetRef.current;
    if (o > 0 && canArchive) {
      if (o > width * FULL_RATIO) void run("archive");
      else setOffset(o > REVEAL_AT ? ACTION_W : 0);
    } else if (o < 0 && canDelete) {
      if (-o > width * FULL_RATIO) void run("delete");
      else setOffset(-o > REVEAL_AT ? -ACTION_W : 0);
    } else {
      setOffset(0);
    }
  }

  function onClickCapture(e: React.MouseEvent<HTMLDivElement>) {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // A tap on an open row closes it instead of opening the card.
    if (offsetRef.current !== 0) {
      e.preventDefault();
      e.stopPropagation();
      setOffset(0);
    }
  }

  const archiveWidth = Math.max(0, offset);
  const deleteWidth = Math.max(0, -offset);
  const ArchiveIcon = archiveIcon === "restore" ? ArchiveRestore : Archive;
  const revealing = offset !== 0 || dragging;

  return (
    <div
      ref={rootRef}
      className={`relative h-full min-w-0 ${roundedClass} ${className}`}
      style={{ overflow: revealing ? "hidden" : "visible" }}
    >
      {/* Action layer sits behind the card */}
      <div
        aria-hidden={!revealing}
        className="pointer-events-none absolute inset-0 flex items-stretch justify-between"
      >
        <div
          className="pointer-events-auto overflow-hidden"
          style={{ width: archiveWidth }}
        >
          {canArchive && (
            <button
              type="button"
              tabIndex={revealing ? 0 : -1}
              onClick={() => void run("archive")}
              className="bg-amber-500 flex h-full flex-col items-center justify-center gap-1 text-[11px] font-extrabold"
              style={{ width: Math.max(archiveWidth, ACTION_W), minWidth: ACTION_W }}
            >
              <ArchiveIcon className="h-5 w-5" />
              {archiveLabel}
            </button>
          )}
        </div>
        <div
          className="pointer-events-auto flex justify-end overflow-hidden"
          style={{ width: deleteWidth }}
        >
          {canDelete && (
            <button
              type="button"
              tabIndex={revealing ? 0 : -1}
              onClick={() => void run("delete")}
              className="flex h-full flex-col items-center justify-center gap-1 bg-rose-500 text-[11px] font-extrabold text-white"
              style={{ width: Math.max(deleteWidth, ACTION_W), minWidth: ACTION_W }}
            >
              <Trash2 className="h-5 w-5" />
              Delete
            </button>
          )}
        </div>
      </div>

      {/* The card itself */}
      <div
        className="relative h-full min-w-0"
        style={{
          transform: `translate3d(${offset}px, 0, 0)`,
          transition: dragging ? "none" : "transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)",
          touchAction: "pan-y",
          userSelect: dragging ? "none" : undefined,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClickCapture={onClickCapture}
        onDragStart={(e) => e.preventDefault()}
      >
        {children}
      </div>
    </div>
  );
}
