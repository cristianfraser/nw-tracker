/**
 * Where a docked chart tooltip sits (`--chart-tooltip-placement: docked`), in viewport pixels.
 *
 * Side: flush against the content's right edge, against its left edge once the pointer is in the
 * right half of the viewport; `DOCK_HYSTERESIS_PX` either side of the middle keeps the previous side.
 * A side whose box would cover the pointer or the hovered point gives way to one that does not.
 *
 * Height: beside the chart, at the chart's top, inside the viewport. Stacked (`stacked`, the phone,
 * or a box that would cover the point from either side): above the chart, else below it, else at the
 * viewport edge farther from the pointer, or at the other one where only that leaves the pointer
 * uncovered.
 */
export const DOCK_HYSTERESIS_PX = 40;
/** The room kept between the box and the pointer or hovered x, so a cursor glyph stays clear. */
export const DOCK_COVER_MARGIN_PX = 8;

export type DockSide = "left" | "right";
export type DockMode = "beside" | "above" | "below" | "edge";

export type DockInput = {
  /** The content's inner edges: right of the sidebar, left of the scrollbar. */
  contentLeft: number;
  contentRight: number;
  viewportWidth: number;
  viewportHeight: number;
  /** The highest the box may go (under the fixed ticker). */
  topInset: number;
  chartTop: number;
  chartBottom: number;
  width: number;
  height: number;
  /** The hovered point's x. */
  pointX: number;
  /** The pointer, when it is on this chart (null from the keyboard). */
  pointer: { x: number; y: number } | null;
  stacked: boolean;
  previous: DockSide | null;
};

export type DockPosition = { side: DockSide; mode: DockMode; left: number; top: number };

export function dockSide(refX: number, viewportWidth: number, previous: DockSide | null): DockSide {
  const middle = viewportWidth / 2;
  if (previous === "right") return refX > middle + DOCK_HYSTERESIS_PX ? "left" : "right";
  if (previous === "left") return refX < middle - DOCK_HYSTERESIS_PX ? "right" : "left";
  return refX > middle ? "left" : "right";
}

/** Null once the chart is out of the viewport: there is no point to describe. */
export function dockPosition(input: DockInput): DockPosition | null {
  const { contentLeft, contentRight, viewportHeight, topInset, chartTop, chartBottom, width, height, pointer, pointX } = input;
  if (chartBottom <= 0 || chartTop >= viewportHeight) return null;
  const leftOf = (side: DockSide) => (side === "left" ? contentLeft : contentRight - width);
  const xs = pointer ? [pointX, pointer.x] : [pointX];
  const covers = (side: DockSide) =>
    xs.some((x) => x >= leftOf(side) - DOCK_COVER_MARGIN_PX && x <= leftOf(side) + width + DOCK_COVER_MARGIN_PX);

  let side = dockSide(pointer?.x ?? pointX, input.viewportWidth, input.previous);
  const other: DockSide = side === "left" ? "right" : "left";
  if (covers(side) && !covers(other)) side = other;
  const left = leftOf(side);
  const lowest = viewportHeight - height;

  if (!input.stacked && !covers(side)) {
    return { side, mode: "beside", left, top: Math.max(topInset, Math.min(chartTop, lowest)) };
  }
  if (chartTop - height >= topInset) return { side, mode: "above", left, top: chartTop - height };
  if (chartBottom <= lowest) return { side, mode: "below", left, top: chartBottom };
  const pointerY = pointer?.y ?? (chartTop + chartBottom) / 2;
  const atTop = topInset;
  const atBottom = Math.max(topInset, lowest);
  const [far, near] = pointerY > viewportHeight / 2 ? [atTop, atBottom] : [atBottom, atTop];
  const clear = (top: number) => !pointer || pointerY < top - DOCK_COVER_MARGIN_PX || pointerY > top + height + DOCK_COVER_MARGIN_PX;
  return { side, mode: "edge", left, top: !clear(far) && clear(near) ? near : far };
}
