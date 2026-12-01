import { describe, expect, it } from "vitest";
import { DOT_HIT_HALF, laneDotHitExtents, laneEventRank, laneLabelLayout } from "./laneLabelLayout";

const shown = (align: "center" | "start" | "end") => ({ align, hidden: false });
const HIDDEN = { align: "center", hidden: true };
/** Every event of the same rank: the earlier one wins a collision. */
const same = (n: number) => Array.from({ length: n }, () => 1);

describe("laneLabelLayout", () => {
  it("centres labels that have room", () => {
    expect(laneLabelLayout([100, 300, 500], [70, 70, 70], same(3), 700)).toEqual([
      shown("center"),
      shown("center"),
      shown("center"),
    ]);
  });

  it("turns two near labels away from each other, on one line", () => {
    expect(laneLabelLayout([200, 240], [70, 70], same(2), 700)).toEqual([shown("end"), shown("start")]);
  });

  it("holds labels inside the lane at its edges", () => {
    expect(laneLabelLayout([10, 690], [70, 70], same(2), 700)).toEqual([shown("start"), shown("end")]);
  });

  it("hides a label with no clear side; its neighbour keeps its own", () => {
    // The first must start at its dot (centred or ended it would leave the lane); the second, 60px
    // on, cannot start at its own dot without touching it: hidden.
    expect(laneLabelLayout([10, 70], [70, 70], same(2), 700)).toEqual([shown("start"), HIDDEN]);
    // With room, the second starts past the first's label.
    expect(laneLabelLayout([10, 100], [70, 70], same(2), 700)).toEqual([shown("start"), shown("start")]);
  });

  it("an event at the right edge makes its near predecessor end before it", () => {
    expect(laneLabelLayout([600, 690], [70, 70], same(2), 700)).toEqual([shown("end"), shown("end")]);
  });

  it("events packed tighter than their labels: the shown ones never overlap", () => {
    const xs = [20, 45, 70, 95];
    const placed = laneLabelLayout(xs, [50, 50, 50, 50], same(4), 150);
    expect(placed).toEqual([shown("start"), HIDDEN, HIDDEN, shown("start")]);
  });

  it("keeps the label of higher rank: a billed amount over the close, the close over an estimate", () => {
    // A close (rank 2) the day before a billed pay-by (rank 1): the pay-by keeps its label.
    expect(laneLabelLayout([200, 210], [70, 70], [2, 1], 700)).toEqual([HIDDEN, shown("center")]);
    // The close over an open bill's estimated pay-by (rank 3), whichever comes first.
    expect(laneLabelLayout([200, 210], [70, 70], [3, 2], 700)).toEqual([HIDDEN, shown("center")]);
    expect(laneLabelLayout([200, 210], [70, 70], [2, 3], 700)).toEqual([shown("center"), HIDDEN]);
    // Equals: the earlier date.
    expect(laneLabelLayout([200, 210], [70, 70], [1, 1], 700)).toEqual([shown("center"), HIDDEN]);
  });

  it("ranks an overdue amount first, then a billed one, the close, an estimated pay-by", () => {
    expect(laneEventRank({ kind: "pay_by", estimate: false, days: -2 })).toBe(0);
    expect(laneEventRank({ kind: "pay_by", estimate: false, days: 5 })).toBe(1);
    expect(laneEventRank({ kind: "close", estimate: false, days: 3 })).toBe(2);
    expect(laneEventRank({ kind: "pay_by", estimate: true, days: 30 })).toBe(3);
    // An overdue amount keeps its label over a billed one it collides with, whatever their order.
    expect(laneLabelLayout([100, 110], [70, 70], [1, 0], 700)).toEqual([HIDDEN, shown("center")]);
  });

  it("throws when the widths or ranks do not match the dots", () => {
    expect(() => laneLabelLayout([1, 2], [3], [1, 1], 100)).toThrow(/2 dots, 1 widths, 2 ranks/);
    expect(() => laneLabelLayout([1, 2], [3, 4], [1], 100)).toThrow(/2 dots, 2 widths, 1 ranks/);
  });
});

describe("laneDotHitExtents", () => {
  it("gives a lone dot the full hit area on both sides", () => {
    expect(laneDotHitExtents([100, 300])).toEqual([
      { left: DOT_HIT_HALF, right: DOT_HIT_HALF },
      { left: DOT_HIT_HALF, right: DOT_HIT_HALF },
    ]);
  });

  it("cuts two near dots' areas at their midpoint, so the nearer dot takes a tap between them", () => {
    // 6px apart: each reaches 3px towards the other, the full half away from it.
    expect(laneDotHitExtents([200, 206])).toEqual([
      { left: DOT_HIT_HALF, right: 3 },
      { left: 3, right: DOT_HIT_HALF },
    ]);
  });

  it("cuts against the nearest dot on each side, in any order", () => {
    expect(laneDotHitExtents([210, 200, 230])).toEqual([
      { left: 5, right: 10 },
      { left: DOT_HIT_HALF, right: 5 },
      { left: 10, right: DOT_HIT_HALF },
    ]);
  });
});
