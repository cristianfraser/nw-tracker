import { describe, expect, it } from "vitest";
import { flashForChange, type SeenValue } from "./numberChangeEffect";

const seen: SeenValue = { shown: "$|1500|", value: 1500, unit: "clp", flash: null };

describe("flashForChange", () => {
  it("flashes a live change of a settled value in the same unit, by its direction", () => {
    expect(flashForChange(seen, { shown: "$|1600|", value: 1600, unit: "clp" }, true, true)).toEqual({ up: true });
    expect(flashForChange(seen, { shown: "$|1400|", value: 1400, unit: "clp" }, true, true)).toEqual({ up: false });
  });

  it("rolls a currency switch", () => {
    expect(flashForChange(seen, { shown: "US$|1.6|", value: 1.6, unit: "usd" }, true, true)).toBeNull();
  });

  it("rolls when the value on screen was dimmed: a placeholder or a held copy giving way", () => {
    expect(flashForChange(seen, { shown: "$|1600|", value: 1600, unit: "clp" }, true, false)).toBeNull();
  });

  it("paints a first value, and rolls in a cell that does not ask to flash", () => {
    expect(flashForChange(null, { shown: "$|1600|", value: 1600, unit: "clp" }, true, true)).toBeNull();
    expect(flashForChange(seen, { shown: "$|1600|", value: 1600, unit: "clp" }, false, true)).toBeNull();
  });

  it("does nothing for a change too small to show", () => {
    expect(flashForChange(seen, { shown: "$|1500|", value: 1500.2, unit: "clp" }, true, true)).toBeNull();
  });
});
