import { describe, expect, it } from "vitest";
import { stepProgressPercent } from "./stepProgress";

describe("stepProgressPercent", () => {
  it("fills with the usual time to 90 %, slows to 95 % at it, and waits there", () => {
    expect([0, 50, 90, 95, 100, 101, 1000].map((s) => Math.round(stepProgressPercent(s, 100) * 100) / 100)).toEqual([0, 50, 90, 92.5, 95, 95, 95]);
  });

  it("waits at 95 % for a step that usually takes no time", () => {
    expect(stepProgressPercent(0, 0)).toBe(95);
  });
});
