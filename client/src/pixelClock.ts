/**
 * The pixel clock faces (`--clock-face: pixel`, `styles/tokens.css`): which whole pixels a face of
 * `size` × `size` CSS px paints for a time. `well` is the dashboard row's sunken box with a tick at
 * each hour (its ground and bevel are CSS); `ring` the phone line's icon, a thin circle and two
 * hands. Lines and the circle are Bresenham's, so no pixel is half painted.
 */
import type { ClockHands } from "./dashboardClocks";
import { oneOf, themeStore, type TraitReader } from "./themeTraits";

export type ClockFaceStyle = "smooth" | "pixel";
export type PixelFaceKind = "well" | "ring";
export type Pixel = readonly [x: number, y: number];
export type PixelFace = {
  size: number;
  /** Painted first: the quarter-less ticks. */
  minor: Pixel[];
  /** The quarter ticks or the ring. */
  marks: Pixel[];
  minuteHand: Pixel[];
  hourHand: Pixel[];
  hub: Pixel[];
};

export function readClockFaceStyle(get: TraitReader): ClockFaceStyle {
  return oneOf("--clock-face", get("--clock-face").trim(), ["smooth", "pixel"]);
}

const clockFaceStore = themeStore(readClockFaceStyle);

/** How the current theme draws the analog faces. */
export const useClockFaceStyle = clockFaceStore.use;

const SIZES = {
  well: { size: 31, minute: 9, hour: 6, hourWidth: 2 },
  ring: { size: 11, minute: 4, hour: 2, hourWidth: 1 },
} as const;
/** The well's ticks end this far from the centre, and start here (quarters) or are one pixel. */
const TICK_OUTER = 12;
const QUARTER_TICK_INNER = 10;

/** Rounds half away from zero, so opposite angles give mirrored pixels. */
const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));

/** The pixel `length` from the centre at `deg` clockwise from 12. */
function point(centre: number, deg: number, length: number): Pixel {
  const a = (deg * Math.PI) / 180;
  return [centre + round(Math.sin(a) * length), centre - round(Math.cos(a) * length)];
}

function line([x0, y0]: Pixel, [x1, y1]: Pixel): Pixel[] {
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  const out: Pixel[] = [];
  let x = x0;
  let y = y0;
  let error = dx + dy;
  for (;;) {
    out.push([x, y]);
    if (x === x1 && y === y1) return out;
    const doubled = 2 * error;
    if (doubled >= dy) {
      error += dy;
      x += sx;
    }
    if (doubled <= dx) {
      error += dx;
      y += sy;
    }
  }
}

/** A hand from the centre; two pixels wide, the second runs beside the first across its slope. */
function hand(centre: number, deg: number, length: number, width: 1 | 2): Pixel[] {
  const end = point(centre, deg, length);
  const pixels = line([centre, centre], end);
  if (width === 1) return pixels;
  const steep = Math.abs(end[1] - centre) >= Math.abs(end[0] - centre);
  const [ox, oy] = steep ? [1, 0] : [0, 1];
  return [...pixels, ...pixels.map(([x, y]): Pixel => [x + ox, y + oy])];
}

/** A one-pixel circle (the midpoint algorithm). */
function circle(centre: number, radius: number): Pixel[] {
  const out: Pixel[] = [];
  let a = radius;
  let b = 0;
  let error = 1 - radius;
  while (a >= b) {
    for (const [u, v] of [[a, b], [b, a], [-a, b], [-b, a], [a, -b], [b, -a], [-a, -b], [-b, -a]] as const) out.push([centre + u, centre + v]);
    b += 1;
    if (error < 0) error += 2 * b + 1;
    else {
      a -= 1;
      error += 2 * (b - a) + 1;
    }
  }
  return out;
}

export function pixelClockFace(kind: PixelFaceKind, hands: ClockHands): PixelFace {
  const { size, minute, hour, hourWidth } = SIZES[kind];
  const centre = (size - 1) / 2;
  const minor: Pixel[] = [];
  const marks: Pixel[] = [];
  const hub: Pixel[] = [];
  if (kind === "ring") {
    marks.push(...circle(centre, centre));
  } else {
    for (let i = 0; i < 12; i++) {
      const quarter = i % 3 === 0;
      const tick = line(point(centre, i * 30, TICK_OUTER), point(centre, i * 30, quarter ? QUARTER_TICK_INNER : TICK_OUTER));
      (quarter ? marks : minor).push(...tick);
    }
    for (let x = centre - 1; x <= centre + 1; x++) for (let y = centre - 1; y <= centre + 1; y++) hub.push([x, y]);
  }
  return { size, minor, marks, minuteHand: hand(centre, hands.minute, minute, 1), hourHand: hand(centre, hands.hour, hour, hourWidth), hub };
}

/** The pixels as one SVG path of unit squares. */
export function pixelPath(pixels: readonly Pixel[]): string {
  return pixels.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join("");
}
