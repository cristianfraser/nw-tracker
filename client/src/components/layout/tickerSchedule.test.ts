import { describe, expect, it } from "vitest";
import { createSampleHold, createTickerSchedule, randomDelay, readTickerStepping, type TickerStepping } from "./tickerSchedule";

const WAIT = { minMs: 5000, maxMs: 10000 };
const BLANK = { minMs: 40_000, maxMs: 80_000 };
const CONFIG: TickerStepping = { stepPx: 5, stepMs: 175, interactiveStepMs: 100, dropFrame: WAIT, nudge: WAIT, missing: BLANK, glitchFrameMs: 70 };
const NONE = { ...CONFIG, dropFrame: null, nudge: null, missing: null };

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
    "--ticker-interactive-step-ms": "100",
    "--ticker-drop-frame": "5 10",
    "--ticker-glitch-nudge": "5 10",
    "--ticker-glitch-missing": "40 80",
    "--ticker-glitch-frame-ms": "70",
  };
  const read = (over: Record<string, string>) => readTickerStepping((name) => ({ ...tokens, ...over })[name] ?? "");

  it("is smooth with no token set", () => {
    expect(readTickerStepping(() => "")).toBeNull();
  });

  it("draws a held strip on the steps' beat unless told another", () => {
    expect(read({ "--ticker-interactive-step-ms": "" })?.interactiveStepMs).toBe(175);
  });

  it("reads each hiccup's own range, off or unset being never", () => {
    expect(read({})).toEqual(CONFIG);
    expect(read({ "--ticker-drop-frame": "off", "--ticker-glitch-missing": "" })).toEqual({ ...CONFIG, dropFrame: null, missing: null });
  });

  it("throws on a stepped motion with no step, or a bad range", () => {
    expect(() => read({ "--ticker-step-px": "" })).toThrow("--ticker-step-px");
    expect(() => read({ "--ticker-glitch-nudge": "10 5" })).toThrow("--ticker-glitch-nudge");
    expect(() => read({ "--ticker-glitch-missing": "40" })).toThrow("--ticker-glitch-missing");
  });
});

describe("randomDelay", () => {
  it("spans the range", () => {
    expect([0, 0.5, 1].map((r) => randomDelay(5000, 10000, () => r))).toEqual([5000, 7500, 10000]);
  });
});

describe("createTickerSchedule", () => {
  it("steps on a fixed beat with nothing else on", () => {
    const events = run(NONE, cycle(0), 700);
    expect(events.map((e) => [e.at, e.kind, e.kind === "step" ? e.px : 0])).toEqual([
      [175, "step", 5],
      [350, "step", 5],
      [525, "step", 5],
      [700, "step", 5],
    ]);
  });

  it("holds one step after the drawn wait and jumps double on the next", () => {
    const events = run({ ...NONE, dropFrame: WAIT }, cycle(0), 10_600);
    const long = events.filter((e) => e.afterMs !== 175);
    // Due at 5000 ms: the step at 5075 is held, and again 5000 ms after that.
    expect(long.map((e) => [e.at, e.afterMs, e.kind === "step" && e.px])).toEqual([
      [5250, 350, 10],
      [10_325, 350, 10],
    ]);
    expect(events.filter((e) => e.kind === "step" && e.px !== 10).every((e) => e.kind === "step" && e.px === 5)).toBe(true);
  });

  it("times each glitch on its own range, between the steps, without moving their beat", () => {
    // Every draw 0.5: a nudge every 7500 ms, a blank every 60 000 ms.
    const events = run({ ...CONFIG, dropFrame: null }, cycle(0.5), 120_200);
    const at = (kind: string) => events.filter((e) => e.kind === kind).map((e) => e.at);
    expect(at("nudge")).toEqual([7500, 15_000, 22_500, 30_000, 37_500, 45_000, 52_500, 67_500, 75_000, 82_500, 90_000, 97_500, 105_000, 112_500]);
    expect(at("missing")).toEqual([60_000, 120_000]);
    // At 60 000 and 120 000 both are due: the blank covers the nudge, with one restore.
    expect(at("restore")).toEqual([...at("nudge"), ...at("missing")].sort((a, b) => a - b).map((t) => t + 70));
    expect(events.filter((e) => e.kind === "step").every((e, i) => e.at === 175 * (i + 1))).toBe(true);
  });

  it("keeps the strip blank when a nudge falls within the blank frame", () => {
    const wait = (ms: number) => ({ minMs: ms, maxMs: ms });
    const events = run({ ...NONE, missing: wait(1000), nudge: wait(1030), glitchFrameMs: 70 }, cycle(0), 1200);
    expect(events.filter((e) => e.kind !== "step").map((e) => [e.at, e.kind])).toEqual([
      [1000, "missing"],
      [1070, "restore"],
    ]);
  });

  it("nudges a pixel on each axis, either way", () => {
    // The first wait, the next one, then the two signs.
    const [nudge] = run({ ...NONE, nudge: WAIT }, cycle(0, 0, 0.2, 0.8), 5100).filter((e) => e.kind === "nudge");
    expect(nudge).toMatchObject({ at: 5000, dx: -1, dy: 1 });
  });
});

describe("createSampleHold", () => {
  it("draws only on the beat, in whole pixels, where the moves add up to", () => {
    const held = createSampleHold(2000, 100, 0);
    const drawn: [number, number][] = [];
    // 60 moves a second of 3.3 px each, the clock asked at every one.
    for (let frame = 1; frame <= 60; frame++) {
      held.move(3.3);
      const { px } = held.sample((frame * 1000) / 60);
      if (px != null) drawn.push([Math.round((frame * 1000) / 60), px]);
    }
    expect(drawn).toHaveLength(10);
    expect(drawn.at(-1)).toEqual([1000, 2198]);
    expect(drawn.every(([, px]) => Number.isInteger(px))).toBe(true);
  });

  it("draws nothing for a hand that rests, and skips the beats a late timer missed", () => {
    const held = createSampleHold(0, 100, 0);
    expect(held.sample(99)).toEqual({ beat: false, px: null });
    expect(held.sample(100)).toEqual({ beat: true, px: null });
    held.move(7);
    expect(held.sample(450)).toEqual({ beat: true, px: 7 });
    expect(held.dueIn(450)).toBe(50);
  });

  it("does not drift over many small moves, and follows an origin that moves", () => {
    const held = createSampleHold(5000, 100, 0);
    for (let i = 0; i < 1000; i++) held.move(0.1);
    for (let i = 0; i < 1000; i++) held.move(-0.1);
    expect(held.flush()).toBe(5000);
    held.move(10);
    held.shift(15_000);
    expect(held.sample(100)).toEqual({ beat: true, px: 20_010 });
  });
});
