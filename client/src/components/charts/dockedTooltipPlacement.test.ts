import { describe, expect, it } from "vitest";
import { DOCK_HYSTERESIS_PX, dockPosition, dockSide, type DockInput, type DockSide } from "./dockedTooltipPlacement";

const base: DockInput = {
  contentLeft: 186,
  contentRight: 1425,
  viewportWidth: 1440,
  viewportHeight: 900,
  topInset: 30,
  chartTop: 300,
  chartBottom: 600,
  width: 260,
  height: 150,
  pointX: 400,
  pointer: { x: 400, y: 450 },
  stacked: false,
  previous: null,
};

const at = (x: number, extra: Partial<DockInput> = {}) => dockPosition({ ...base, pointX: x, pointer: { x, y: 450 }, ...extra })!;

/** The side at each x of a sweep, each step remembering the one before. */
function sweep(xs: number[], start: DockSide | null = null): DockSide[] {
  let previous = start;
  return xs.map((x) => (previous = at(x, { previous }).side));
}

describe("dockSide", () => {
  it("takes the half of the viewport away from the pointer with no previous side", () => {
    expect(dockSide(700, 1440, null)).toBe("right");
    expect(dockSide(740, 1440, null)).toBe("left");
  });

  it("keeps the previous side inside the band around the middle", () => {
    expect(dockSide(720 + DOCK_HYSTERESIS_PX - 1, 1440, "right")).toBe("right");
    expect(dockSide(720 - DOCK_HYSTERESIS_PX + 1, 1440, "left")).toBe("left");
    expect(dockSide(720 + DOCK_HYSTERESIS_PX + 1, 1440, "right")).toBe("left");
    expect(dockSide(720 - DOCK_HYSTERESIS_PX - 1, 1440, "left")).toBe("right");
  });
});

describe("dockPosition", () => {
  it("is flush with the content edge of its side, at the chart's top", () => {
    expect(at(400)).toEqual({ side: "right", mode: "beside", left: 1425 - 260, top: 300 });
    expect(at(1000)).toEqual({ side: "left", mode: "beside", left: 186, top: 300 });
  });

  it("flips once each way over a sweep, and back", () => {
    const xs = Array.from({ length: 101 }, (_, i) => 250 + i * 10);
    const flips = (sides: DockSide[]) => sides.filter((s, i) => i > 0 && s !== sides[i - 1]).length;
    const out = sweep(xs);
    expect(flips(out)).toBe(1);
    expect(flips(sweep([...xs].reverse(), out.at(-1)!))).toBe(1);
  });

  it("never covers the pointer or the hovered point", () => {
    for (let x = 190; x <= 1420; x += 5) {
      for (const previous of [null, "left", "right"] as const) {
        const p = at(x, { previous });
        expect(x >= p.left && x <= p.left + 260).toBe(false);
      }
    }
  });

  it("clears the pointer when the hovered point is elsewhere", () => {
    const p = dockPosition({ ...base, contentRight: 900, viewportWidth: 1800, pointX: 500, pointer: { x: 700, y: 450 } })!;
    expect(p.side).toBe("left");
  });

  it("keeps inside the viewport and under the ticker", () => {
    expect(at(400, { chartTop: -100 }).top).toBe(30);
    expect(at(400, { chartTop: 850, chartBottom: 1100 }).top).toBe(750);
  });

  it("is gone with the chart out of the viewport", () => {
    expect(dockPosition({ ...base, chartTop: -400, chartBottom: -10 })).toBeNull();
    expect(dockPosition({ ...base, chartTop: 901, chartBottom: 1200 })).toBeNull();
  });

  it("stacks on the phone: above the chart, else below, else at the far viewport edge", () => {
    const phone = { contentLeft: 0, contentRight: 375, viewportWidth: 375, viewportHeight: 812, width: 225, stacked: true };
    expect(at(100, phone)).toEqual({ side: "right", mode: "above", left: 150, top: 150 });
    expect(at(300, phone)).toMatchObject({ side: "left", mode: "above", left: 0 });
    expect(at(100, { ...phone, chartTop: 100, chartBottom: 400 })).toMatchObject({ mode: "below", top: 400 });
    expect(at(100, { ...phone, chartTop: 100, chartBottom: 800 })).toMatchObject({ mode: "edge", top: 30 });
  });

  it("takes the other viewport edge when only that one leaves the pointer uncovered", () => {
    const tall = { contentLeft: 0, contentRight: 375, viewportWidth: 375, viewportHeight: 812, stacked: true, chartTop: 100, chartBottom: 800, height: 382 };
    expect(at(100, { ...tall, pointer: { x: 100, y: 410 } })).toMatchObject({ mode: "edge", top: 430 });
    expect(at(100, { ...tall, pointer: { x: 100, y: 600 } })).toMatchObject({ mode: "edge", top: 30 });
  });

  it("stacks when the box would cover the point from either side", () => {
    expect(at(300, { contentLeft: 0, contentRight: 600, viewportWidth: 600, width: 400 }).mode).toBe("above");
  });
});
