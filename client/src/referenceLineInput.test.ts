import { describe, expect, it } from "vitest";
import { parseReferenceAmount } from "./referenceLineInput";

describe("parseReferenceAmount", () => {
  it("reads thousands by the decimal-separator setting", () => {
    expect(parseReferenceAmount("300.000", "comma")).toBe(300_000);
    expect(parseReferenceAmount("300,000", "period")).toBe(300_000);
  });

  it("refuses what is not a whole amount above zero", () => {
    expect(["", "0", "-5", "1,5", "abc"].map((t) => parseReferenceAmount(t, "comma"))).toEqual([null, null, null, null, null]);
  });
});
