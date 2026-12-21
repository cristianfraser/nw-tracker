import { describe, expect, it } from "vitest";
import { conversionRate } from "./conversionRate.js";

describe("a conversion's rate", () => {
  it("reads pesos per foreign unit, whichever leg comes first", () => {
    const want = { rate: 930.5, base: "usd", quote: "clp" };
    expect(conversionRate({ amount: -930_500, currency: "clp" }, { amount: 1_000, currency: "usd" }, "t")).toEqual(want);
    expect(conversionRate({ amount: 1_000, currency: "usd" }, { amount: 930_500, currency: "clp" }, "t")).toEqual(want);
  });

  it("between two foreign currencies, the later code per unit of the other, to four decimals", () => {
    expect(conversionRate({ amount: 100, currency: "eur" }, { amount: 110.123456, currency: "usd" }, "t")).toEqual({
      rate: 1.1012,
      base: "eur",
      quote: "usd",
    });
  });

  it("refuses an empty leg or one currency", () => {
    expect(() => conversionRate({ amount: 0, currency: "clp" }, { amount: 1, currency: "usd" }, "t")).toThrow();
    expect(() => conversionRate({ amount: 1, currency: "usd" }, { amount: 1, currency: "usd" }, "t")).toThrow();
  });
});
