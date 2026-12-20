import { describe, expect, it } from "vitest";
import { activityRails } from "./activityRail.js";

const run = { tone: "run" } as const;
const wait = { tone: "wait" } as const;
const done = { tone: "done" } as const;
const none = new Set<number>();

describe("activity rails", () => {
  it("leaves a list with no link without lanes", () => {
    expect(activityRails([1, 2, 3], [], new Set([1]), none)).toEqual({ lanes: 0, rails: [[], [], []] });
  });

  it("brackets a linked pair across the line between them, which it passes", () => {
    // Tests (1) runs, the hourly poll (2) runs beside it, the deploy (3) waits for the tests.
    expect(activityRails([1, 2, 3, 4], [[1, 3]], new Set([1, 2]), new Set([3]))).toEqual({
      lanes: 1,
      rails: [[{ shape: "start", ...run }], [{ shape: "pass", ...run }], [{ shape: "end", ...run }], [null]],
    });
  });

  it("taps every member of a chain and colours a bracket with nothing running as waiting", () => {
    expect(activityRails([5, 6, 7], [[5, 6], [6, 7]], none, new Set([6, 7]))).toEqual({
      lanes: 1,
      rails: [[{ shape: "start", ...wait }], [{ shape: "tap", ...wait }], [{ shape: "end", ...wait }]],
    });
  });

  it("colours a bracket whose members all finished as done", () => {
    // A deploy (1) and the test gate it came from (2), both finished.
    expect(activityRails([1, 2], [[2, 1]], none, none)).toEqual({
      lanes: 1,
      rails: [[{ shape: "start", ...done }], [{ shape: "end", ...done }]],
    });
  });

  it("gives overlapping chains their own lane and lets chains that follow each other share one", () => {
    // 1–3 and 2–4 overlap; 5–6 starts after 1–3 ends.
    const { lanes, rails } = activityRails([1, 2, 3, 4, 5, 6], [[1, 3], [2, 4], [5, 6]], none, none);
    expect(lanes).toBe(2);
    expect(rails.map((r) => r.map((c) => c?.shape ?? null))).toEqual([
      ["start", null],
      ["pass", "start"],
      ["end", "pass"],
      [null, "end"],
      ["start", null],
      ["end", null],
    ]);
  });

  it("draws nothing for a link whose other end is not listed", () => {
    expect(activityRails([1, 2], [[1, 99]], none, none)).toEqual({ lanes: 0, rails: [[], []] });
  });
});
