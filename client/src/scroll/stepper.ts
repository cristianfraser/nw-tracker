/**
 * The arithmetic of stepped scrolling (steppedScroll.ts): wheel events to whole steps. Pure.
 *
 * Two kinds of wheel stream. A mouse wheel sends one event per detent (an operating system may
 * scale its size by how fast it turns: that is the acceleration, so the size is ignored): each event
 * is `lines` steps. A trackpad sends many small deltas, which add up to a step each time they cross
 * one, so the distance follows the fingers and nothing else.
 *
 * A step is whole lines of the box, near a share of what it shows (`resolveStep`), so the box is chosen between reading an
 * event (`readWheel`) and counting its steps (`takeSteps`).
 *
 * After a trackpad flick macOS keeps sending decaying «momentum» events and the browser does not say
 * which they are. They are recognised by their shape (a few strictly shrinking deltas after a fast
 * peak) and dropped until the stream ends, turns round or grows again. A guess: the events needed to
 * recognise a tail still scroll, and fingers slowing down smoothly read the same as a tail.
 */

/** A silence longer than this ends a gesture. */
export const GESTURE_GAP_MS = 80;
/** Travel short of a step is kept this long: fingers creeping send events further apart than a gesture's. */
export const REST_KEEP_MS = 500;
/** A gesture that opens with a delta this large is a wheel, not fingers. */
export const NOTCH_MIN_PX = 40;
/** Only a gesture that got this fast (px in one event) has momentum worth cutting. */
export const TAIL_MIN_PEAK_PX = 12;
/** A tail is this many events in a row, each smaller than the one before… */
export const TAIL_EVENTS = 4;
/** …and none under this share of it (momentum decays smoothly). */
export const TAIL_MIN_RATIO = 0.6;
/** Inside a tail, this many events in a row growing by at least the two figures below are fingers again. */
export const RESTART_RISES = 2;
export const RESTART_GROWTH = 1.2;
export const RESTART_MIN_PX = 2;
/** Inside a tail, this many equal deltas of this size or more are fingers holding a speed. */
export const PLATEAU_EVENTS = 10;
export const PLATEAU_MIN_PX = 6;
/** The other axis takes a gesture over when it is this many times the locked one. */
const AXIS_TAKEOVER = 4;

export type Axis = "x" | "y";

/** What a wheel event says, `deltaMode` included; the `wheelDelta*` pair is absent in some browsers. */
export type WheelSample = {
  t: number;
  dx: number;
  dy: number;
  mode: number;
  wheelDeltaX?: number;
  wheelDeltaY?: number;
  shiftKey: boolean;
};

export type StepperState = {
  t: number;
  axis: Axis;
  sign: 1 | -1;
  kind: "notch" | "pixel";
  /** Pixels travelled that do not make a step yet. */
  rest: number;
  peak: number;
  /** The last sizes, newest last. */
  recent: number[];
  tail: boolean;
  rises: number;
  flat: number;
};

export type WheelReading = {
  state: StepperState;
  axis: Axis;
  /** This event opens a gesture: the scroller, and with it the step, is chosen again. */
  fresh: boolean;
  /** 1 or -1 for a detent of a mouse wheel, else 0. */
  notch: 1 | -1 | 0;
};

/** How big a step is in a box (the theme's tokens). */
export type StepSizes = { min: number; ratio: number; max: number };

/** `ideal`: a share of the box's visible height within the limits; `step`: the nearest whole number of lines, at least one. */
export function resolveStep(height: number, line: number, { min, ratio, max }: StepSizes): { ideal: number; step: number } {
  if (!(line > 0)) throw new Error(`stepped scroll: a line of ${line}px`);
  const ideal = Math.max(min, Math.min(max, height * ratio));
  return { ideal, step: line * Math.max(1, Math.round(ideal / line)) };
}

/** A border or a rounded half pixel: one row of a list may be this much off the others. */
const ROW_TOLERANCE_PX = 1;

/** What the rows starting at `tops` repeat every, or null when they are not all one height. */
export function rowPitch(tops: readonly number[]): number | null {
  const gaps = tops.slice(1).map((top, i) => top - tops[i]!);
  const pitch = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  return pitch !== undefined && pitch >= 1 && gaps.every((gap) => Math.abs(gap - pitch) <= ROW_TOLERANCE_PX) ? pitch : null;
}

function isNotch(mode: number, delta: number, wheelDelta: number | undefined): boolean {
  // Lines or pages: only a wheel reports them.
  if (mode !== 0) return true;
  // A detent is 120 in `wheelDelta`; a trackpad's is three times its pixels, whatever they are.
  if (wheelDelta && wheelDelta % 120 === 0 && Math.abs(wheelDelta) !== 3 * Math.abs(delta)) return true;
  return Math.abs(delta) >= NOTCH_MIN_PX;
}

/** Takes one event; null when it moves neither axis. A pixel stream's travel piles up in `rest`. */
export function readWheel(previous: StepperState | null, sample: WheelSample): WheelReading | null {
  let { dx, dy, wheelDeltaX, wheelDeltaY } = sample;
  // Shift turns a vertical wheel sideways; some systems have already done it.
  if (sample.shiftKey && dx === 0) [dx, dy, wheelDeltaX, wheelDeltaY] = [dy, 0, wheelDeltaY, 0];
  if (dx === 0 && dy === 0) return null;

  const open = previous && sample.t - previous.t <= GESTURE_GAP_MS ? previous : null;
  const dominant: Axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
  let axis = open?.axis ?? dominant;
  if (open && dominant !== axis) {
    const [mine, other] = axis === "x" ? [dx, dy] : [dy, dx];
    if (Math.abs(other) > AXIS_TAKEOVER * (Math.abs(mine) + 1)) axis = dominant;
  }
  const delta = axis === "x" ? dx : dy;
  // Nothing on the locked axis: the gesture goes on, nothing moves.
  if (delta === 0) return { state: { ...open!, t: sample.t }, axis, fresh: false, notch: 0 };

  const size = Math.abs(delta);
  const sign = delta > 0 ? 1 : -1;
  const notchLike = isNotch(sample.mode, delta, axis === "x" ? wheelDeltaX : wheelDeltaY);
  let state = open && open.axis === axis && open.sign === sign ? open : null;

  // A trackpad gesture stays one however fast it gets; a wheel's ends with a delta no wheel sends.
  if ((!state && notchLike) || (state?.kind === "notch" && notchLike)) {
    return {
      state: { t: sample.t, axis, sign, kind: "notch", rest: 0, peak: 0, recent: [], tail: false, rises: 0, flat: 0 },
      axis,
      fresh: true,
      notch: sign,
    };
  }
  if (state?.kind === "notch") state = null;

  let rises = 0;
  let flat = 0;
  if (state?.tail) {
    const last = state.recent[state.recent.length - 1]!;
    if (size >= last * RESTART_GROWTH && size >= last + RESTART_MIN_PX) rises = state.rises + 1;
    if (size === last && size >= PLATEAU_MIN_PX) flat = state.flat + 1;
    if (rises >= RESTART_RISES || flat >= PLATEAU_EVENTS) state = null;
  }

  const fresh = state === null;
  const recent = [...(state?.recent ?? []), size].slice(-TAIL_EVENTS);
  const peak = Math.max(state?.peak ?? 0, size);
  const decaying =
    peak >= TAIL_MIN_PEAK_PX &&
    recent.length === TAIL_EVENTS &&
    recent.every((value, i) => i === 0 || (value < recent[i - 1]! && value >= recent[i - 1]! * TAIL_MIN_RATIO));
  const tail = (state?.tail ?? false) || decaying;
  const kept =
    state ?? (previous?.kind === "pixel" && previous.axis === axis && previous.sign === sign && sample.t - previous.t <= REST_KEEP_MS ? previous : null);
  const rest = tail ? 0 : (kept?.rest ?? 0) + delta;
  return { state: { t: sample.t, axis, sign, kind: "pixel", rest, peak, recent, tail, rises, flat }, axis, fresh, notch: 0 };
}

/** The whole steps a reading moves, signed, and the state with them taken out. */
export function takeSteps({ state, notch }: WheelReading, step: number, lines: number): { state: StepperState; steps: number } {
  if (notch) return { state, steps: notch * lines };
  if (state.kind !== "pixel") return { state, steps: 0 };
  const steps = Math.trunc(state.rest / step) || 0;
  return { state: { ...state, rest: state.rest - steps * step }, steps };
}

/** Under a pixel: a scroll position is fractional at some zoom levels. */
const GRID_TOLERANCE_PX = 0.75;

/** Where a box's steps fall: see `boxStep.ts`. */
export type StepGrid = { step: number; origin: number; rows: boolean };

/**
 * Where `n` steps from `pos` end. A list of equal rows lands on its rows again, at
 * `origin + k * step` (or the start). Anything else moves by exactly the steps, so a position a
 * scrollbar left keeps its offset.
 */
export function scrollTarget(pos: number, n: number, { step, origin, rows }: StepGrid, max: number): number {
  if (n === 0) return pos;
  let to = pos + n * step;
  if (rows) {
    const slack = GRID_TOLERANCE_PX / step;
    const at = Math.max(0, (pos - origin) / step);
    const k = (n > 0 ? Math.floor(at + slack) : Math.ceil(at - slack)) + n;
    to = k <= 0 ? 0 : origin + k * step;
  }
  return Math.min(max, Math.max(0, to));
}

/** A page: what shows, less one step kept for the eye. */
export function pageSteps(client: number, step: number): number {
  return Math.max(1, Math.floor(client / step) - 1);
}
