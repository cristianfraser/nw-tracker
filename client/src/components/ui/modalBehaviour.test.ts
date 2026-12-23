import { describe, expect, it } from "vitest";
import { clampDragOffset, mayFlashScreen, readModalBehaviour } from "./modalBehaviour";

describe("readModalBehaviour", () => {
  it("closes on an outside click and does not drag when a theme says nothing", () => {
    expect(readModalBehaviour(() => "")).toEqual({
      outsideClick: "close",
      drag: "none",
      toastDrag: "none",
      titleBar: "full",
      windowTitle: "link",
      phoneDialog: "sheet",
    });
  });

  it("throws on a value it does not know", () => {
    expect(() => readModalBehaviour((name) => (name === "--modal-drag" ? "anywhere" : ""))).toThrow(/--modal-drag/);
  });
});

describe("mayFlashScreen", () => {
  it("lets the first flash through, then one per half second of however many clicks", () => {
    let last: number | null = null;
    const flashed: number[] = [];
    for (const now of [0, 190, 380, 570, 760, 950]) {
      if (mayFlashScreen(now, last)) flashed.push((last = now));
    }
    expect(flashed).toEqual([0, 570]);
  });
});

describe("clampDragOffset", () => {
  const rest = { left: 420.5, top: 250, width: 600 };
  const viewport = { width: 1440, height: 900 };

  it("leaves an offset that keeps the title bar in view, in whole pixels", () => {
    expect(clampDragOffset({ x: 100.4, y: -80.6 }, rest, 24, viewport)).toEqual({ x: 100, y: -81 });
  });

  it("stops the title bar at each edge", () => {
    expect(clampDragOffset({ x: -5000, y: -5000 }, rest, 24, viewport)).toEqual({ x: -420, y: -250 });
    expect(clampDragOffset({ x: 5000, y: 5000 }, rest, 24, viewport)).toEqual({ x: 419, y: 626 });
  });

  it("keeps the left edge of a dialog wider than the viewport in it", () => {
    expect(clampDragOffset({ x: -50, y: 0 }, { left: 0, top: 10, width: 500 }, 24, { width: 400, height: 600 }).x).toBe(0);
  });
});
