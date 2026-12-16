import { describe, expect, it } from "vitest";
import { nextMismatchStreak } from "./differenceStreak.js";

describe("nextMismatchStreak", () => {
  it("counts reads in a row with the same difference, and restarts on another", () => {
    expect(nextMismatchStreak(0, { status: "mismatch", diff: 5, streak: 3 })).toBe(0);
    expect(nextMismatchStreak(5, null)).toBe(1);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 5, streak: 1 })).toBe(2);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 4, streak: 1 })).toBe(1);
    expect(nextMismatchStreak(5, { status: "ok", diff: 0, streak: 0 })).toBe(1);
    // A tolerance on the sameness: a difference that drifts within it continues the streak.
    const near = (a: number, b: number) => Math.abs(a - b) <= 0.01 * Math.abs(b);
    expect(nextMismatchStreak(100.5, { status: "mismatch", diff: 100, streak: 1 }, near)).toBe(2);
    expect(nextMismatchStreak(102, { status: "mismatch", diff: 100, streak: 1 }, near)).toBe(1);
  });
});
