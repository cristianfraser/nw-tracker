import { describe, expect, it } from "vitest";
import { createTickerSchedule, randomDelay, readTickerStepping, type TickerStepping } from "./tickerSchedule";

const CONFIG: TickerStepping = { stepPx: 5, stepMs: 175, dropFrame: true, nudge: true, missing: true, glitchFrameMs: 70, minMs: 5000, maxMs: 10000 };

/** A random source that repeats the given values. */
function cycle(...values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

/** The events of the schedule's first `ms`, each with its own time. */
function run(config: TickerStepping, random: () => number, ms: number) {
  const next = createTickerSchedule(config, random);
  const events: (ReturnType<typeof next> & { at: number })[] = [];
  let at = 0;
  for (;;) {
    const event = next();
    at += event.afterMs;
    if (at > ms) return events;
    events.push({ ...event, at });
  }
}

describe("readTickerStepping", () => {
  const tokens: Record<string, string> = {
    "--ticker-motion": "stepped",
    "--ticker-step-px": "5px",
    "--ticker-step-ms": "175",
    "--ticker-glitch-nudge": "on",
    "--ticker-glitch-frame-ms": "70",
    "--ticker-glitch-min-s": "5",
    "--ticker-glitch-max-s": "10",
  };
  const read = (over: Record<string, string>) => readTickerStepping((name) => ({ ...tokens, ...over })[name] ?? "");

  it("is smooth with no token set", () => {
    expect(readTickerStepping(() => "")).toBeNull();
  });

  it("reads the stepped motion, an unset switch off", () => {
    expect(read({})).toEqual({ ...CONFIG, dropFrame: false, missing: false });
  });

  it("throws on a stepped motion with no step, or a reversed range", () => {
    expect(() => read({ "--ticker-step-px": "" })).toThrow("--ticker-step-px");
    expect(() => read({ "--ticker-glitch-max-s": "4" })).toThrow("below");
  });
});

describe("randomDelay", () => {
  it("spans the range", () => {
    expect([0, 0.5, 1].map((r) => randomDelay(5000, 10000, () => r))).toEqual([5000, 7500, 10000]);
  });
});

describe("createTickerSchedule", () => {
  it("steps on a fixed beat with nothing else on", () => {
    const events = run({ ...CONFIG, dropFrame: false, nudge: false, missing: false }, cycle(0), 700);
    expect(events.map((e) => [e.at, e.kind, e.kind === "step" ? e.px : 0])).toEqual([
      [175, "step", 5],
      [350, "step", 5],
      [525, "step", 5],
      [700, "step", 5],
    ]);
  });

  it("holds one step after the drawn wait and jumps double on the next", () => {
    const events = run({ ...CONFIG, nudge: false, missing: false }, cycle(0), 10_600);
    const long = events.filter((e) => e.afterMs !== 175);
    // Due at 5000 ms: the step at 5075 is held, and again 5000 ms after that.
    expect(long.map((e) => [e.at, e.afterMs, e.kind === "step" && e.px])).toEqual([
      [5250, 350, 10],
      [10_325, 350, 10],
    ]);
    expect(events.filter((e) => e.kind === "step" && e.px !== 10).every((e) => e.kind === "step" && e.px === 5)).toBe(true);
  });

  it("glitches between the steps without moving their beat, and restores a frame later", () => {
    // Every draw 0.5: waits of 7500 ms, the second of the two kinds.
    const events = run({ ...CONFIG, dropFrame: false }, cycle(0.5), 15_200);
    const glitches = events.filter((e) => e.kind !== "step");
    expect(glitches.map((e) => [e.at, e.kind])).toEqual([
      [7500, "missing"],
      [7570, "restore"],
      [15_000, "missing"],
      [15_070, "restore"],
    ]);
    expect(events.filter((e) => e.kind === "step").every((e, i) => e.at === 175 * (i + 1))).toBe(true);
  });

  it("nudges a pixel on each axis, either way", () => {
    // The delay, then the kind (first: nudge), the next delay, and the two signs.
    const [nudge] = run({ ...CONFIG, dropFrame: false }, cycle(0, 0, 0, 0.2, 0.8), 5100).filter((e) => e.kind === "nudge");
    expect(nudge).toMatchObject({ at: 5000, dx: -1, dy: 1 });
  });
});
