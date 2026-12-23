import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pageSteps, readWheel, resolveStep, rowPitch, scrollTarget, takeSteps, type StepperState, type WheelSample } from "./stepper";
import fixtures from "./wheelFixtures.json";

const CONFIG = { step: 14, lines: 3 };

function stepWheel(previous: StepperState | null, sample: WheelSample, { step, lines }: typeof CONFIG) {
  const reading = readWheel(previous, sample);
  return reading && { axis: reading.axis, ...takeSteps(reading, step, lines) };
}

/** Feeds a fixture stream of [gap, dx, dy]; `shape` adds what a browser says besides. */
function replay(stream: number[][], shape: (dx: number, dy: number) => Partial<WheelSample> = () => ({}), from?: { t: number; state: StepperState | null }) {
  let t = from?.t ?? 1000;
  let state = from?.state ?? null;
  const steps: number[] = [];
  for (const [gap, dx, dy] of stream as [number, number, number][]) {
    t += gap;
    const result = stepWheel(state, { t, dx, dy, mode: 0, shiftKey: false, ...shape(dx, dy) }, CONFIG);
    state = result?.state ?? state;
    steps.push(result?.steps ?? 0);
  }
  return { steps, total: steps.reduce((a, b) => a + b, 0), t, state };
}

const sum = (stream: number[][]) => stream.reduce((a, [, , dy]) => a + dy!, 0);
/** Chrome on macOS: a trackpad's `wheelDelta` is −3 × px, a wheel's 120 per detent. */
const trackpad = (dx: number, dy: number) => ({ wheelDeltaX: -3 * dx, wheelDeltaY: -3 * dy });

describe("a mouse wheel", () => {
  it("is `lines` steps a detent, whatever size the event says", () => {
    expect(replay(fixtures.notch).steps).toEqual([3, 3, 3, 3, 3, -3, -3, -3]);
    // Chrome on macOS: a slow detent is 4px, an accelerated one hundreds.
    for (const dy of [4.000244, 40, 92, 480]) {
      expect(replay([[0, 0, dy]], () => ({ wheelDeltaY: -120 })).total).toBe(3);
    }
    // Firefox: lines.
    expect(replay([[0, 0, -1]], () => ({ mode: 1 })).total).toBe(-3);
  });

  it("counts each event of a fast spin, with no momentum cut", () => {
    const spin = [200, 160, 130, 110, 100, 90].map((dy, i) => [i ? 20 : 0, 0, dy]);
    expect(replay(spin).steps).toEqual([3, 3, 3, 3, 3, 3]);
  });

  it("goes sideways with shift", () => {
    const result = stepWheel(null, { t: 0, dx: 0, dy: 100, mode: 0, shiftKey: true }, CONFIG)!;
    expect([result.axis, result.steps]).toEqual(["x", 3]);
  });
});

describe("a trackpad", () => {
  it("moves the distance the fingers did, in whole steps", () => {
    for (const shape of [trackpad, () => ({})]) {
      expect(replay(fixtures.slowDrag, shape).total).toBe(Math.trunc(sum(fixtures.slowDrag) / 14));
    }
  });

  it("is linear: the same travel in bigger pieces is the same steps", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 11 }), { minLength: 1, maxLength: 60 }), (deltas) => {
        const stream = deltas.map((d, i) => [i ? 16 : 0, 0, d]);
        expect(replay(stream, trackpad).total).toBe(Math.trunc(sum(stream) / 14));
      })
    );
  });

  it("drops the momentum after a flick, past the events that show it", () => {
    const lift = replay(fixtures.flickLift, trackpad);
    const tail = replay(fixtures.flickTail, trackpad, lift);
    // Three momentum events move before four shrinking ones in a row give the tail away.
    expect(tail.steps.slice(3).every((n) => n === 0)).toBe(true);
    const leaked = tail.total * CONFIG.step;
    expect(leaked).toBeLessThanOrEqual(sum(fixtures.flickTail.slice(0, 3)) + CONFIG.step);
    expect(leaked).toBeLessThan(sum(fixtures.flickTail) / 4);
  });

  it("takes fingers that come back mid-tail as a new gesture", () => {
    const tail = replay(fixtures.flickTail.slice(0, 20), trackpad, replay(fixtures.flickLift, trackpad));
    for (const again of [
      [3, 9, 18, 30, 38],
      [-4, -10, -20, -30],
    ]) {
      const next = replay(again.map((d) => [16, 0, d]), trackpad, tail);
      expect(Math.sign(next.total)).toBe(Math.sign(again[0]!));
    }
  });

  it("adds up fingers creeping, whose events come further apart than a gesture's", () => {
    const creep = Array.from({ length: 12 }, () => [130, 0, 5]);
    expect(replay(creep, trackpad).total).toBe(Math.trunc(sum(creep) / 14));
    // A real pause forgets what was short of a step.
    expect(replay([[0, 0, 10], [900, 0, 10]], trackpad).total).toBe(0);
  });

  it("keeps going when a slowing drag settles on a speed", () => {
    const slowing = replay([30, 27, 24, 21, 19].map((d) => [16, 0, d]), trackpad);
    const held = replay(Array.from({ length: 30 }, () => [16, 0, 19]), trackpad, slowing);
    expect(held.total).toBeGreaterThan(20);
  });

  it("does not cut a slow drag, whatever it does", () => {
    const stream = [9, 8, 7, 6, 5, 5, 4, 3, 3, 4, 6, 8].map((d, i) => [i ? 16 : 0, 0, d]);
    expect(replay(stream, trackpad).total).toBe(Math.trunc(sum(stream) / 14));
  });

  it("keeps the axis it began on through a sideways wobble", () => {
    const result = replay([[0, 1, 8], [16, 6, 5], [16, 0, 9]], trackpad);
    expect(result.state?.axis).toBe("y");
    expect(result.total).toBe(1);
  });
});

describe("a box's step", () => {
  const sizes = { min: 20, ratio: 0.044, max: 36 };

  it("is the whole number of lines nearest its share of the visible height, at least one", () => {
    expect(resolveStep(294, 15, { ...sizes, min: 18 }).step).toBe(15);
    expect(resolveStep(796, 15, sizes).step).toBe(30);
    expect(resolveStep(152, 14, sizes).step).toBe(14);
    expect(resolveStep(900, 14, sizes).step).toBe(42);
    expect(resolveStep(294, 34, sizes).step).toBe(34);
    expect(resolveStep(294, 90, sizes).step).toBe(90);
  });

  it("holds the ideal between the limits", () => {
    expect([100, 700, 2000].map((h) => Math.round(resolveStep(h, 1, sizes).ideal))).toEqual([20, 31, 36]);
  });

  it("takes rows' pitch only when they are all one height", () => {
    expect(rowPitch([2, 36, 70, 104])).toBe(34);
    // The first row lacks the border the others have.
    expect(rowPitch([2, 35, 69, 103])).toBe(34);
    expect(rowPitch([2, 36.4, 70.2])).toBeCloseTo(34.4);
    expect(rowPitch([0, 45, 188])).toBeNull();
    // Side by side, not rows.
    expect(rowPitch([10, 10, 10])).toBeNull();
  });

  it("is what a pixel stream is counted in", () => {
    const stream = (step: number) => {
      let state: StepperState | null = null;
      let total = 0;
      for (let i = 0; i < 18; i++) {
        const taken: ReturnType<typeof takeSteps> | null = stepWheel(state, { t: i * 16, dx: 0, dy: 10, mode: 0, shiftKey: false }, { step, lines: 3 })!;
        state = taken!.state;
        total += taken!.steps;
      }
      return total * step;
    };
    expect([stream(20), stream(36)]).toEqual([180, 180]);
  });
});

describe("where steps end", () => {
  const free = { step: 14, origin: 0, rows: false };
  const list = { step: 34, origin: 25, rows: true };

  it("moves exactly the steps, keeping the offset a scrollbar left", () => {
    expect(scrollTarget(0, 3, free, 1000)).toBe(42);
    expect(scrollTarget(50, 1, free, 1000)).toBe(64);
    expect(scrollTarget(50, -1, free, 1000)).toBe(36);
    expect(scrollTarget(995, 1, free, 1000)).toBe(1000);
    expect(scrollTarget(5, -1, free, 1000)).toBe(0);
    expect(scrollTarget(50, 0, free, 1000)).toBe(50);
  });

  it("lands a list of equal rows on its rows again", () => {
    expect(scrollTarget(0, 1, list, 1000)).toBe(59);
    expect(scrollTarget(59, -1, list, 1000)).toBe(0);
    expect(scrollTarget(10, -1, list, 1000)).toBe(0);
    expect(scrollTarget(59, 2, list, 1000)).toBe(127);
    // Left between two rows: the first step is the shorter one that reaches a row.
    expect(scrollTarget(70, 1, list, 1000)).toBe(93);
    expect(scrollTarget(70, -1, list, 1000)).toBe(59);
    expect(scrollTarget(1000, -1, list, 1000)).toBe(977);
  });

  it("never goes against the wheel or past an end", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 5000, noNaN: true }), fc.integer({ min: -40, max: 40 }).filter((n) => n !== 0), fc.integer({ min: 4, max: 64 }), fc.boolean(), (pos, n, step, rows) => {
        const next = scrollTarget(pos, n, { step, origin: 0, rows }, 5000);
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThanOrEqual(5000);
        expect((next - pos) * Math.sign(n)).toBeGreaterThanOrEqual(-1);
        expect(Math.abs(next - pos)).toBeLessThanOrEqual(Math.abs(n) * step + 1);
      })
    );
  });

  it("pages by what shows less a step", () => {
    expect(pageSteps(300, 14)).toBe(20);
    expect(pageSteps(10, 14)).toBe(1);
  });
});
