import { describe, expect, it } from "vitest";
import { isTap } from "./tapPress";

describe("isTap", () => {
  const down = { x: 100, y: 200, at: 1000 };

  it("takes a short touch that stays in place, a finger's wobble included", () => {
    expect(isTap(down, { x: 100, y: 200, at: 1080 })).toBe(true);
    expect(isTap(down, { x: 106, y: 194, at: 1080 })).toBe(true);
  });

  it("leaves a drag and a long press to the browser", () => {
    expect(isTap(down, { x: 100, y: 230, at: 1080 })).toBe(false);
    expect(isTap(down, { x: 100, y: 200, at: 1700 })).toBe(false);
  });
});
