/**
 * A chart tooltip as a window of the app rather than of the chart (`--chart-tooltip-placement:
 * docked`): fixed, against a side of the content, beside its chart (`dockedTooltipPlacement.ts`).
 * It renders through a portal, so no chart or tile clips it; inside an open dialog it goes into the
 * dialog, which a body child would sit under. The caller's own tooltip box is its child.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { NARROW_VIEWPORT_MEDIA_QUERY } from "../../useIsNarrowViewport";
import { dockPosition, type DockSide } from "./dockedTooltipPlacement";
import { pageScrollbarInset } from "../../scrollbars/drawnScrollbars";

const MAX_WIDTH_PX = 360;
const NARROW_MAX_WIDTH_SHARE = 0.6;

/** Per chart while the pointer stays on it: its side, and the largest box so far, so it does not reflow. */
type Dock = { side: DockSide | null; width: number; height: number };
const docks = new WeakMap<Element, Dock>();

function dockOf(chart: Element): Dock {
  let dock = docks.get(chart);
  if (!dock) {
    dock = { side: null, width: 0, height: 0 };
    docks.set(chart, dock);
    chart.addEventListener("pointerleave", () => docks.delete(chart), { once: true });
  }
  return dock;
}

/**
 * The pointer is followed only while a docked tooltip is up; each one hears of its moves. A chart
 * may swap its tooltip for a new one a frame later (seen on a tap), so the last to go leaves the
 * listeners, and the pointer they know, this long.
 */
const SWAP_GRACE_MS = 500;
let letGo = 0;
let lastPointer: { x: number; y: number } | null = null;
const followers = new Set<() => void>();

function trackPointer(e: MouseEvent): void {
  lastPointer = { x: e.clientX, y: e.clientY };
  for (const moved of followers) moved();
}

function followPointer(moved: () => void): () => void {
  window.clearTimeout(letGo);
  if (followers.size === 0) {
    window.addEventListener("pointermove", trackPointer, { capture: true, passive: true });
    window.addEventListener("pointerdown", trackPointer, { capture: true, passive: true });
    // A tap is over before its tooltip mounts: of its events only the click is still to come.
    window.addEventListener("click", trackPointer, { capture: true, passive: true });
  }
  followers.add(moved);
  return () => {
    followers.delete(moved);
    if (followers.size === 0) letGo = window.setTimeout(stopTracking, SWAP_GRACE_MS);
  };
}

function stopTracking(): void {
  window.removeEventListener("pointermove", trackPointer, { capture: true });
  window.removeEventListener("pointerdown", trackPointer, { capture: true });
  window.removeEventListener("click", trackPointer, { capture: true });
  lastPointer = null;
}

/** What does not move with the pointer: the viewport and the app's content in it. */
type Frame = { width: number; height: number; contentLeft: number; topInset: number; narrow: boolean };

function readFrame(): Frame {
  const { clientHeight } = document.documentElement;
  // Less a drawn page scrollbar, which the root's client box includes.
  const clientWidth = document.documentElement.clientWidth - pageScrollbarInset();
  const main = document.querySelector(".layout-main")?.getBoundingClientRect();
  const ticker = document.querySelector(".market-ticker-panel")?.getBoundingClientRect();
  return {
    width: clientWidth,
    height: clientHeight,
    contentLeft: Math.max(0, main?.left ?? 0),
    topInset: Math.max(0, ticker?.bottom ?? 0),
    narrow: window.matchMedia(NARROW_VIEWPORT_MEDIA_QUERY).matches,
  };
}

/**
 * Keeps the box placed: at most once a frame, and reading the layout once each time (every read
 * comes before the first write). `marker` sits at the hovered point's x, inside the chart.
 */
function dockBox(box: HTMLElement, marker: HTMLElement) {
  const chart = marker.closest(".chart-box, .rates-plot") ?? marker.closest(".recharts-wrapper") ?? marker.parentElement!;
  let frame: Frame | null = null;
  let pending = 0;
  let placedThisFrame = false;

  // Out of the chart, the box would lose the chart's type.
  const context = getComputedStyle(marker);
  box.style.fontFamily = context.fontFamily;
  box.style.lineHeight = context.lineHeight;
  // Its width is its content's wherever it stands, so measuring it takes no move to the edge.
  box.style.width = "max-content";

  const place = () => {
    cancelAnimationFrame(pending);
    pending = 0;
    placedThisFrame = true;
    requestAnimationFrame(() => {
      placedThisFrame = false;
    });
    frame ??= readFrame();
    const dock = dockOf(chart);
    const maxWidth = frame.narrow ? Math.floor(frame.width * NARROW_MAX_WIDTH_SHARE) : MAX_WIDTH_PX;
    box.style.display = "";
    box.style.maxWidth = `${maxWidth}px`;

    const size = box.getBoundingClientRect();
    const rect = chart.getBoundingClientRect();
    const pointX = marker.getBoundingClientRect().left;
    // A moved ancestor (a dragged dialog) is what `fixed` measures from: take its offset back.
    const offsetX = size.left - (parseFloat(box.style.left) || 0);
    const offsetY = size.top - (parseFloat(box.style.top) || 0);
    const placed = box.style.left !== "";

    dock.width = Math.min(Math.max(dock.width, Math.ceil(size.width)), maxWidth);
    dock.height = Math.max(dock.height, Math.round(size.height));
    const on = lastPointer;
    const pointer = on && on.x >= rect.left && on.x <= rect.right && on.y >= rect.top && on.y <= rect.bottom ? on : null;
    const at = dockPosition({
      contentLeft: frame.contentLeft,
      contentRight: frame.width,
      viewportWidth: frame.width,
      viewportHeight: frame.height,
      topInset: frame.topInset,
      chartTop: rect.top,
      chartBottom: rect.bottom,
      width: dock.width,
      height: dock.height,
      pointX,
      pointer,
      stacked: frame.narrow,
      previous: dock.side,
    });
    if (!at) {
      box.style.display = "none";
      return;
    }
    dock.side = at.side;
    box.dataset.dockSide = at.side;
    box.dataset.dockMode = at.mode;
    box.style.minWidth = `${dock.width}px`;
    box.style.minHeight = `${dock.height}px`;
    box.style.left = `${at.left - (placed ? offsetX : 0)}px`;
    box.style.top = `${at.top - (placed ? offsetY : 0)}px`;
    // The first placement has no earlier one to read the offset from.
    if (!placed && box.parentElement !== document.body) place();
  };

  const later = () => {
    if (!pending) pending = requestAnimationFrame(place);
  };
  const stale = () => {
    frame = null;
    later();
  };
  const forgetSize = () => {
    const dock = docks.get(chart);
    if (dock) dock.width = dock.height = 0;
    box.style.minWidth = "";
    box.style.minHeight = "";
  };
  const onBlur = () => {
    forgetSize();
    later();
  };
  const unfollow = followPointer(later);
  window.addEventListener("scroll", stale, { capture: true, passive: true });
  window.addEventListener("resize", stale);
  window.addEventListener("blur", onBlur);

  return {
    /** The content or the hovered point changed: now, unless this frame already had its placement. */
    contentChanged: () => (placedThisFrame ? later() : place()),
    dispose: () => {
      unfollow();
      window.removeEventListener("scroll", stale, { capture: true });
      window.removeEventListener("resize", stale);
      window.removeEventListener("blur", onBlur);
      cancelAnimationFrame(pending);
      forgetSize();
    },
  };
}

export function DockedChartTooltip({
  pointX,
  children,
}: {
  /** The hovered point's `left` in the chart's own containing block. */
  pointX: number | string;
  children: ReactNode;
}) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const dockedRef = useRef<ReturnType<typeof dockBox> | null>(null);
  const [host, setHost] = useState<Element | null>(null);

  useLayoutEffect(() => {
    setHost(markerRef.current?.closest("dialog") ?? document.body);
  }, []);

  useLayoutEffect(() => {
    const marker = markerRef.current;
    const box = boxRef.current;
    if (!host || !marker || !box) return;
    const docked = dockBox(box, marker);
    dockedRef.current = docked;
    return () => {
      dockedRef.current = null;
      docked.dispose();
    };
  }, [host]);

  // Every render: the content and the hovered point move the box.
  useLayoutEffect(() => {
    dockedRef.current?.contentChanged();
  });

  return (
    <>
      <span ref={markerRef} aria-hidden style={{ position: "absolute", left: pointX, top: 0, width: 0, height: 0 }} />
      {host
        ? createPortal(
            <div ref={boxRef} className="chart-tooltip-docked">
              {children}
            </div>,
            host
          )
        : null}
    </>
  );
}
