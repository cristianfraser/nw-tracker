/**
 * The stepped ticker's timing (`--ticker-motion: stepped`, `styles/tokens.css`): the strip jumps a
 * step at a time, now and then drops a frame (one step is held, the next jumps double) or glitches
 * for a short frame. Pure: the time is its own, counted from the waits it hands out, and chance
 * comes from the caller; `marqueeConveyor.ts` sets the timers and draws.
 */
import { numberToken, oneOf, themeStore, type TraitReader } from "../../themeTraits";

export type TickerStepping = {
  stepPx: number;
  stepMs: number;
  dropFrame: boolean;
  /** The glitches: the strip a pixel off both ways, or blank, for `glitchFrameMs`. */
  nudge: boolean;
  missing: boolean;
  glitchFrameMs: number;
  /** The wait before the next glitch, and before the next dropped frame: each drawn on its own. */
  minMs: number;
  maxMs: number;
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
  const on = (name: string) => oneOf(name, read(name), ["off", "on"]) === "on";
  const required = (name: string, unit: "px" | "", needed = true): number => {
    const n = numberToken(name, read(name), unit);
    if (n == null && !needed) return 0;
    if (n == null || n <= 0) throw new Error(`theme trait: ${name} must be above zero when the ticker is stepped`);
    return n;
  };
  const dropFrame = on("--ticker-drop-frame");
  const nudge = on("--ticker-glitch-nudge");
  const missing = on("--ticker-glitch-missing");
  const timed = dropFrame || nudge || missing;
  const stepping = {
    stepPx: required("--ticker-step-px", "px"),
    stepMs: required("--ticker-step-ms", ""),
    dropFrame,
    nudge,
    missing,
    glitchFrameMs: required("--ticker-glitch-frame-ms", "", nudge || missing),
    minMs: required("--ticker-glitch-min-s", "", timed) * 1000,
    maxMs: required("--ticker-glitch-max-s", "", timed) * 1000,
  };
  if (stepping.maxMs < stepping.minMs) throw new Error("theme trait: --ticker-glitch-max-s is below --ticker-glitch-min-s");
  return stepping;
}

const tickerStore = themeStore(readTickerStepping);

/** The current theme's stepped motion; the same object until the theme changes. */
export const useTickerStepping = tickerStore.use;

/** A wait drawn evenly between the two. */
export function randomDelay(minMs: number, maxMs: number, random: () => number): number {
  return minMs + random() * (maxMs - minMs);
}

/**
 * The events in order, each with the wait since the one before. A glitch takes its frame out of
 * the step interval it lands in: the steps keep their beat.
 */
export function createTickerSchedule(config: TickerStepping, random: () => number): () => TickerEvent & { afterMs: number } {
  const delay = () => randomDelay(config.minMs, config.maxMs, random);
  const kinds = [...(config.nudge ? ["nudge" as const] : []), ...(config.missing ? ["missing" as const] : [])];
  const sign = () => (random() < 0.5 ? -1 : 1);
  let now = 0;
  let stepAt = config.stepMs;
  let glitchAt = kinds.length > 0 ? delay() : Infinity;
  let restoreAt = Infinity;
  let dropAt = config.dropFrame ? delay() : Infinity;
  let holding = false;

  const emit = (at: number, event: TickerEvent) => {
    const afterMs = at - now;
    now = at;
    return { ...event, afterMs };
  };

  return () => {
    for (;;) {
      if (restoreAt <= Math.min(stepAt, glitchAt)) {
        const at = restoreAt;
        restoreAt = Infinity;
        return emit(at, { kind: "restore" });
      }
      if (glitchAt < stepAt) {
        const at = glitchAt;
        const kind = kinds[Math.floor(random() * kinds.length)]!;
        restoreAt = at + config.glitchFrameMs;
        glitchAt = at + delay();
        return emit(at, kind === "nudge" ? { kind, dx: sign(), dy: sign() } : { kind });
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
        dropAt = at + delay();
        continue;
      }
      return emit(at, { kind: "step", px: config.stepPx });
    }
  };
}
