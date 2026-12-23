import { describe, expect, it } from "vitest";
import { findScroller, type AxisBox } from "./scrollChain";

const box = (over: Partial<AxisBox> = {}): AxisBox => ({ scrolls: true, pos: 0, max: 100, contain: false, ...over });
const find = (boxes: AxisBox[], sign: number) => findScroller(boxes.keys(), (i) => boxes[i]!, sign);

describe("findScroller", () => {
  it("is the innermost box with room that way", () => {
    expect(find([box({ scrolls: false }), box(), box()], 1)).toBe(1);
    expect(find([box({ max: 0 }), box()], 1)).toBe(1);
  });

  it("chains outward only from a box at its end", () => {
    const inner = box({ pos: 100 });
    expect(find([inner, box()], 1)).toBe(1);
    expect(find([inner, box()], -1)).toBe(0);
  });

  it("stops at a box that contains its overscroll", () => {
    expect(find([box({ pos: 100, contain: true }), box()], 1)).toBeNull();
    // A box with nothing to scroll contains nothing.
    expect(find([box({ max: 0, contain: true }), box()], 1)).toBe(1);
  });

  it("is null under a locked page and at every end", () => {
    expect(find([box({ pos: 100 }), box({ scrolls: false })], 1)).toBeNull();
    expect(find([box()], -1)).toBeNull();
  });
});
