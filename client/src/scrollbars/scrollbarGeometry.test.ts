import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pageDirection, pageStep, scrollForThumb, thumbBox } from "./scrollbarGeometry";

describe("thumbBox", () => {
  it("is the box's share of the content, at the scroll position's share of the travel", () => {
    expect(thumbBox(0, 1000, 250, 200, 16)).toEqual({ size: 50, offset: 0 });
    expect(thumbBox(375, 1000, 250, 200, 16)).toEqual({ size: 50, offset: 75 });
    expect(thumbBox(750, 1000, 250, 200, 16)).toEqual({ size: 50, offset: 150 });
  });

  it("never shrinks under the minimum, and still reaches the end", () => {
    expect(thumbBox(99_900, 100_000, 100, 200, 16)).toEqual({ size: 16, offset: 184 });
  });

  it("is absent when the content fits or the track cannot hold it", () => {
    expect(thumbBox(0, 250, 250, 200, 16)).toBeNull();
    expect(thumbBox(0, 1000, 250, 10, 16)).toBeNull();
  });
});

describe("scrollForThumb", () => {
  it("clamps a drag past either end of the track", () => {
    expect(scrollForThumb(-30, 50, 200, 1000, 250)).toBe(0);
    expect(scrollForThumb(999, 50, 200, 1000, 250)).toBe(750);
  });

  it("puts the thumb back where it was dragged to, within a pixel", () => {
    fc.assert(
      fc.property(fc.integer({ min: 100, max: 800 }), fc.integer({ min: 1, max: 20_000 }), fc.double({ min: 0, max: 1, noNaN: true }), (client, extra, share) => {
        const scroll = client + extra;
        const at = thumbBox(0, scroll, client, client, 16)!;
        const offset = Math.round((client - at.size) * share);
        const back = thumbBox(scrollForThumb(offset, at.size, client, scroll, client), scroll, client, client, 16)!;
        expect(Math.abs(back.offset - offset)).toBeLessThanOrEqual(1);
      })
    );
  });
});

describe("paging", () => {
  it("goes toward the pointer and stops under it", () => {
    const thumb = { size: 50, offset: 75 };
    expect(pageDirection(10, thumb)).toBe(-1);
    expect(pageDirection(75, thumb)).toBe(0);
    expect(pageDirection(124, thumb)).toBe(0);
    expect(pageDirection(125, thumb)).toBe(1);
  });

  it("scrolls less than the box, and at least a line", () => {
    expect(pageStep(400)).toBe(350);
    expect(pageStep(20)).toBe(40);
  });
});
