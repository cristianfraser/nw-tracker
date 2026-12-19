import { describe, expect, it } from "vitest";
import { HERO_WINDOW_DAYS, HERO_WINDOWS, nextHeroWindow, sparklinePaths } from "./heroSparkline";

describe("hero sparkline", () => {
  it("cycles 1M → 3M → 6M → 1Y → 1M", () => {
    expect(HERO_WINDOWS.map(nextHeroWindow)).toEqual(["3m", "6m", "1y", "1m"]);
    expect(HERO_WINDOWS.map((w) => HERO_WINDOW_DAYS[w])).toEqual([30, 91, 182, 365]);
  });

  it("scales the values into the box, highest at the top", () => {
    const p = sparklinePaths([0, 10, 5], 100, 20, 0);
    expect(p?.line).toBe("M0 20 L50 0 L100 10");
    expect(p?.area).toBe("M0 20 L50 0 L100 10 L100 20 L0 20 Z");
  });

  it("draws a flat series at mid-height and nothing under two points", () => {
    expect(sparklinePaths([4, 4], 10, 10, 0)?.line).toBe("M0 5 L10 5");
    expect(sparklinePaths([4], 10, 10)).toBeNull();
    expect(() => sparklinePaths([1, Number.NaN], 10, 10)).toThrow();
  });
});
