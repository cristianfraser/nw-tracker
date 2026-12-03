import { describe, expect, it } from "vitest";
import { DEFAULT_MIN_INTERVAL_MINUTES, minIntervalArg } from "./runGuard.js";

describe("minIntervalArg", () => {
  it("reads --min-interval=, the default without it, and refuses anything but a number ≥ 0", () => {
    expect(minIntervalArg(["--apply"])).toBe(DEFAULT_MIN_INTERVAL_MINUTES);
    expect(minIntervalArg(["--apply", "--min-interval=0"])).toBe(0);
    expect(minIntervalArg(["--min-interval=45"])).toBe(45);
    expect(() => minIntervalArg(["--min-interval="])).toThrow(/--min-interval/);
    expect(() => minIntervalArg(["--min-interval=soon"])).toThrow(/expected a number/);
    expect(() => minIntervalArg(["--min-interval=-5"])).toThrow(/expected a number/);
  });
});
