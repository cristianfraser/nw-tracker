import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { clampDragOffset, type Offset } from "./modalBehaviour";
import { pageScrollbarInset } from "../../scrollbars/drawnScrollbars";
import { playUiSound } from "../../uiSounds";

/** How far a press moves, in px, before it is a drag and not a press. */
const DRAG_THRESHOLD = 4;

export type DragHandlers = {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onLostPointerCapture: () => void;
};

/**
 * Moves a floating window (a dialog, the mortgage toast) by its title bar, back where it rests each
 * time it opens. The handlers go on the bar, which also carries `data-title-drag`; null when the
 * window does not move. `property` is the CSS property the offset is written to: one that neither
 * the window's own placing nor its transitions use (a dialog animates `transform`, a toast
 * `translate`). The keyboard has nothing to do here: focus, Escape and the × are as they were.
 */
export function useTitleDrag(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  open: boolean,
  property: "translate" | "transform" = "translate"
): DragHandlers | null {
  const offset = useRef<Offset>({ x: 0, y: 0 });
  /** `moved`: the drag has begun, which a press alone is not. */
  const grab = useRef<{ x: number; y: number; from: Offset; moved: boolean } | null>(null);
  const moveTo = useRef((wanted: Offset) => {
    const el = ref.current;
    const bar = el?.querySelector("[data-title-drag]");
    if (!el || !bar) return;
    const box = el.getBoundingClientRect();
    // The root's client box: the viewport less any scrollbar, which would cover the ×.
    const { clientWidth, clientHeight: height } = document.documentElement;
    const width = clientWidth - pageScrollbarInset();
    offset.current = clampDragOffset(
      wanted,
      { left: box.left - offset.current.x, top: box.top - offset.current.y, width: box.width },
      bar.getBoundingClientRect().bottom - box.top,
      { width, height }
    );
    const { x, y } = offset.current;
    el.style[property] = property === "translate" ? `${x}px ${y}px` : `translate(${x}px, ${y}px)`;
  }).current;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || !open) return;
    offset.current = { x: 0, y: 0 };
    // A moved window stays reachable when the viewport or its own content changes size.
    const keepInView = () => {
      if (offset.current.x !== 0 || offset.current.y !== 0) moveTo(offset.current);
    };
    window.addEventListener("resize", keepInView);
    const resized = new ResizeObserver(keepInView);
    resized.observe(el);
    return () => {
      window.removeEventListener("resize", keepInView);
      resized.disconnect();
      el.style[property] = "";
      grab.current = null;
    };
  }, [ref, enabled, open, property, moveTo]);

  if (!enabled) return null;
  return {
    onPointerDown: (e) => {
      if (e.button !== 0 || (e.target as Element).closest("button, a, input, select, textarea")) return;
      // No text selection while dragging.
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      grab.current = { x: e.clientX, y: e.clientY, from: offset.current, moved: false };
    },
    onPointerMove: (e) => {
      const g = grab.current;
      if (!g) return;
      if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) >= DRAG_THRESHOLD) {
        g.moved = true;
        playUiSound("drag-start", { gesture: true });
      }
      moveTo({ x: g.from.x + e.clientX - g.x, y: g.from.y + e.clientY - g.y });
    },
    onLostPointerCapture: () => {
      if (grab.current?.moved) playUiSound("drop");
      grab.current = null;
    },
  };
}
