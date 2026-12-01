import { describe, expect, it } from "vitest";
import { laneLabelLayout } from "./laneLabelLayout";

describe("laneLabelLayout", () => {
  it("centres labels that have room", () => {
    expect(laneLabelLayout([100, 300, 500], [70, 70, 70], 700)).toEqual([
      { align: "center", tier: 0 },
      { align: "center", tier: 0 },
      { align: "center", tier: 0 },
    ]);
  });

  it("turns two near labels away from each other, on one line", () => {
    expect(laneLabelLayout([200, 240], [70, 70], 700)).toEqual([
      { align: "end", tier: 0 },
      { align: "start", tier: 0 },
    ]);
  });

  it("holds labels inside the lane at its edges", () => {
    expect(laneLabelLayout([10, 690], [70, 70], 700)).toEqual([
      { align: "start", tier: 0 },
      { align: "end", tier: 0 },
    ]);
  });

  it("an event at the left edge pushes its near neighbour to start past it, not on top of it", () => {
    // The first must start at its dot (centred or ended it would leave the lane); the second, 60px
    // on, cannot start at its own dot without touching it, so it drops to the second tier.
    expect(laneLabelLayout([10, 70], [70, 70], 700)).toEqual([
      { align: "start", tier: 0 },
      { align: "center", tier: 1 },
    ]);
    // With room, the second starts past the first's label.
    expect(laneLabelLayout([10, 100], [70, 70], 700)).toEqual([
      { align: "start", tier: 0 },
      { align: "start", tier: 0 },
    ]);
  });

  it("an event at the right edge makes its near predecessor end before it", () => {
    expect(laneLabelLayout([600, 690], [70, 70], 700)).toEqual([
      { align: "end", tier: 0 },
      { align: "end", tier: 0 },
    ]);
  });

  it("a label turned to one side never reaches back into an event further away", () => {
    // 287px lane: an end-aligned middle label would span 88–158 and hit the centred first one
    // (51–121), so the middle one starts at its dot; the third, with no side clear of it, takes the
    // second tier instead of overlapping.
    const placed = laneLabelLayout([86, 153, 187], [70, 70, 70], 287);
    expect(placed).toEqual([
      { align: "center", tier: 0 },
      { align: "start", tier: 0 },
      { align: "center", tier: 1 },
    ]);
  });

  it("throws when the widths do not match the dots", () => {
    expect(() => laneLabelLayout([1, 2], [3], 100)).toThrow(/2 dots, 1 widths/);
  });
});
