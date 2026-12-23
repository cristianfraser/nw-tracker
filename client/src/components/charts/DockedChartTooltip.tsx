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

let lastPointer: { x: number; y: number } | null = null;
if (typeof window !== "undefined") {
  const track = (e: PointerEvent) => {
    lastPointer = { x: e.clientX, y: e.clientY };
  };
  window.addEventListener("pointermove", track, { capture: true, passive: true });
  window.addEventListener("pointerdown", track, { capture: true, passive: true });
}

/** `marker` sits at the hovered point's x, inside the chart. */
function place(box: HTMLElement, marker: HTMLElement): void {
  const chart = marker.closest(".chart-box, .rates-plot") ?? marker.closest(".recharts-wrapper") ?? marker.parentElement!;
  const dock = dockOf(chart);
  const { clientHeight } = document.documentElement;
  // Less a drawn page scrollbar, which the root's client box includes.
  const clientWidth = document.documentElement.clientWidth - pageScrollbarInset();
  const narrow = window.matchMedia(NARROW_VIEWPORT_MEDIA_QUERY).matches;
  const maxWidth = narrow ? Math.floor(clientWidth * NARROW_MAX_WIDTH_SHARE) : MAX_WIDTH_PX;
  // Out of the chart, the box would lose the chart's type.
  const context = getComputedStyle(marker);
  box.style.fontFamily = context.fontFamily;
  box.style.lineHeight = context.lineHeight;
  box.style.display = "";
  box.style.left = "0px";
  box.style.top = "0px";
  box.style.maxWidth = `${maxWidth}px`;
  box.style.minWidth = "";
  box.style.minHeight = "";
  dock.width = Math.min(Math.max(dock.width, Math.ceil(box.getBoundingClientRect().width)), maxWidth);
  box.style.minWidth = `${dock.width}px`;
  dock.height = Math.max(dock.height, box.offsetHeight);
  box.style.minHeight = `${dock.height}px`;

  const rect = chart.getBoundingClientRect();
  const main = document.querySelector(".layout-main")?.getBoundingClientRect();
  const ticker = document.querySelector(".market-ticker-panel")?.getBoundingClientRect();
  const on = lastPointer;
  const pointer = on && on.x >= rect.left && on.x <= rect.right && on.y >= rect.top && on.y <= rect.bottom ? on : null;
  const at = dockPosition({
    contentLeft: Math.max(0, main?.left ?? 0),
    contentRight: clientWidth,
    viewportWidth: clientWidth,
    viewportHeight: clientHeight,
    topInset: Math.max(0, ticker?.bottom ?? 0),
    chartTop: rect.top,
    chartBottom: rect.bottom,
    width: dock.width,
    height: dock.height,
    pointX: marker.getBoundingClientRect().left,
    pointer,
    stacked: narrow,
    previous: dock.side,
  });
  if (!at) {
    box.style.display = "none";
    return;
  }
  dock.side = at.side;
  box.dataset.dockSide = at.side;
  box.dataset.dockMode = at.mode;
  box.style.left = `${at.left}px`;
  box.style.top = `${at.top}px`;
  // A moved ancestor (a dragged dialog) is what `fixed` measures from: take its offset back.
  const got = box.getBoundingClientRect();
  if (Math.abs(got.left - at.left) > 0.5 || Math.abs(got.top - at.top) > 0.5) {
    box.style.left = `${2 * at.left - got.left}px`;
    box.style.top = `${2 * at.top - got.top}px`;
  }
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
  const [host, setHost] = useState<Element | null>(null);

  useLayoutEffect(() => {
    setHost(markerRef.current?.closest("dialog") ?? document.body);
  }, []);

  // Every render: the content, the hovered point and the pointer all move the box.
  useLayoutEffect(() => {
    const marker = markerRef.current;
    const box = boxRef.current;
    if (!marker || !box) return;
    const again = () => place(box, marker);
    again();
    window.addEventListener("pointermove", again, { passive: true });
    window.addEventListener("scroll", again, { capture: true, passive: true });
    window.addEventListener("resize", again);
    return () => {
      window.removeEventListener("pointermove", again);
      window.removeEventListener("scroll", again, { capture: true });
      window.removeEventListener("resize", again);
    };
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
