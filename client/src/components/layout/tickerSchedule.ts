/**
 * The stepped ticker's timing (`--ticker-motion: stepped`, `styles/tokens.css`): the strip jumps a
 * step at a time, now and then drops a frame (one step is held, the next jumps double) or glitches
 * for a short frame. A hand's drag and the glide after it are drawn on a beat too (`createSampleHold`).
 * Pure: the time is its own, counted from the waits it hands out, and chance
 * comes from the caller; `marqueeConveyor.ts` sets the timers and draws.
 */
import { numberToken, oneOf, themeStore, type TraitReader } from "../../themeTraits";

/** The wait before the next of one kind of hiccup, drawn evenly between the two. */
export type TickerWait = { minMs: number; maxMs: number };

export type TickerStepping = {
  stepPx: number;
  stepMs: number;
  /** How often the strip is redrawn while a hand holds it and in the glide after. */
  interactiveStepMs: number;
  /** Each hiccup has its own timer and range; null: it never happens. */
  dropFrame: TickerWait | null;
  /** The glitches: the strip a pixel off both ways, or blank, for `glitchFrameMs`. */
  nudge: TickerWait | null;
  missing: TickerWait | null;
  glitchFrameMs: number;
};

export type TickerEvent =
  | { kind: "step"; px: number }
  | { kind: "nudge"; dx: number; dy: number }
  | { kind: "missing" }
  /** The glitch frame is over. */
  | { kind: "restore" };

/** The stepped motion the theme asks for, or null for the smooth one. */
export function readTickerStepping(get: TraitReader): TickerStepping | null {
  const read = (name: string) => get(name).trim();
  if (oneOf("--ticker-motion", read("--ticker-motion"), ["smooth", "stepped"]) === "smooth") return null;
  const required = (name: string, unit: "px" | "", needed = true): number => {
    const n = numberToken(name, read(name), unit);
    if (n == null && !needed) return 0;
    if (n == null || n <= 0) throw new Error(`theme trait: ${name} must be above zero when the ticker is stepped`);
    return n;
  };
  /** `off` (or unset), or the range in seconds: `<min> <max>`. */
  const wait = (name: string): TickerWait | null => {
    const raw = read(name);
    if (raw === "" || raw === "off") return null;
    const [min, max, ...rest] = raw.split(/\s+/).map((part) => numberToken(name, part, ""));
    if (min == null || max == null || rest.length > 0 || min <= 0 || max < min) {
      throw new Error(`theme trait: ${name} is «${raw}», expected off or «<min> <max>» seconds`);
    }
    return { minMs: min * 1000, maxMs: max * 1000 };
  };
  const nudge = wait("--ticker-glitch-nudge");
  const missing = wait("--ticker-glitch-missing");
  const stepMs = required("--ticker-step-ms", "");
  return {
    stepPx: required("--ticker-step-px", "px"),
    stepMs,
    interactiveStepMs: required("--ticker-interactive-step-ms", "", false) || stepMs,
    dropFrame: wait("--ticker-drop-frame"),
    nudge,
    missing,
    glitchFrameMs: required("--ticker-glitch-frame-ms", "", nudge != null || missing != null),
  };
}

const tickerStore = themeStore(readTickerStepping);
const plainStore = themeStore((get): TickerStepping | null => {
  const stepping = readTickerStepping(get);
  return stepping && { ...stepping, dropFrame: null, nudge: null, missing: null };
});

/** The current theme's stepped motion; the same object until the theme changes. */
export const useTickerStepping = tickerStore.use;
/** The same motion without the hiccups (a strip that is not the ticker: the clock line). */
export const usePlainStepping = plainStore.use;

/**
 * Sample and hold: a position that moves as it pleases, drawn in whole pixels once a beat. The
 * moves add up exactly, so rounding never drifts it. The time is the caller's.
 */
export function createSampleHold(startPx: number, beatMs: number, startedAt: number) {
  let exact = startPx;
  let drawn = startPx;
  let dueAt = startedAt + beatMs;
  return {
    move(byPx: number): void {
      exact += byPx;
    },
    /** The origin moved (the drawn position was put back by the same): nothing is seen to move. */
    shift(byPx: number): void {
      exact += byPx;
      drawn += byPx;
    },
    /** How long until the next beat. */
    dueIn(now: number): number {
      return Math.max(0, dueAt - now);
    },
    /** At a beat, where to draw it, if not where it is drawn; before one, null. */
    sample(now: number): { beat: boolean; px: number | null } {
      if (now < dueAt) return { beat: false, px: null };
      // Beats missed by a late timer are skipped, not made up.
      dueAt += beatMs * (Math.floor((now - dueAt) / beatMs) + 1);
      const at = Math.round(exact);
      if (at === drawn) return { beat: true, px: null };
      drawn = at;
      return { beat: true, px: at };
    },
    /** Where it is, rounded, drawn now whatever the beat. */
    flush(): number {
      drawn = Math.round(exact);
      return drawn;
    },
  };
}

/** A wait drawn evenly between the two. */
export function randomDelay(minMs: number, maxMs: number, random: () => number): number {
  return minMs + random() * (maxMs - minMs);
}

/**
 * The events in order, each with the wait since the one before. A glitch takes its frame out of
 * the step interval it lands in: the steps keep their beat. The three hiccups run on timers of
 * their own; a nudge that falls while the strip is blank is skipped, a blank covers a nudge.
 */
export function createTickerSchedule(config: TickerStepping, random: () => number): () => TickerEvent & { afterMs: number } {
  const next = (from: number, wait: TickerWait | null) => (wait ? from + randomDelay(wait.minMs, wait.maxMs, random) : Infinity);
  const sign = () => (random() < 0.5 ? -1 : 1);
  let now = 0;
  let stepAt = config.stepMs;
  let nudgeAt = next(0, config.nudge);
  let missingAt = next(0, config.missing);
  let restoreAt = Infinity;
  let blank = false;
  let dropAt = next(0, config.dropFrame);
  let holding = false;

  const emit = (at: number, event: TickerEvent) => {
    const afterMs = at - now;
    now = at;
    return { ...event, afterMs };
  };

  return () => {
    for (;;) {
      if (restoreAt <= Math.min(stepAt, nudgeAt, missingAt)) {
        const at = restoreAt;
        restoreAt = Infinity;
        blank = false;
        return emit(at, { kind: "restore" });
      }
      if (missingAt < stepAt && missingAt <= nudgeAt) {
        const at = missingAt;
        restoreAt = at + config.glitchFrameMs;
        blank = true;
        missingAt = next(at, config.missing);
        return emit(at, { kind: "missing" });
      }
      if (nudgeAt < stepAt) {
        const at = nudgeAt;
        nudgeAt = next(at, config.nudge);
        if (blank) continue;
        restoreAt = at + config.glitchFrameMs;
        return emit(at, { kind: "nudge", dx: sign(), dy: sign() });
      }
      const at = stepAt;
      stepAt += config.stepMs;
      if (holding) {
        holding = false;
        return emit(at, { kind: "step", px: 2 * config.stepPx });
      }
      if (at >= dropAt) {
        // The dropped frame: nothing moves now, the next step makes it up.
        holding = true;
        dropAt = next(at, config.dropFrame);
        continue;
      }
      return emit(at, { kind: "step", px: config.stepPx });
    }
  };
}
