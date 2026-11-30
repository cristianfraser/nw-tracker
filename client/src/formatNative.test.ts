import { describe, expect, it } from "vitest";
import { formatClp, formatMoney } from "./format";
import { cardBillingFormatter, formatCardBilling } from "./formatNative";

describe("formatCardBilling", () => {
  it("prints a peso billing frame exactly as the peso formatter did", () => {
    for (const n of [0, -0.4, 1234, -1234, 1234567.6, -5000000]) {
      expect(formatCardBilling(n, "clp")).toBe(formatClp(n));
    }
  });

  it("prints the billing currency's own symbol and digits", () => {
    expect(formatCardBilling(1234.5, "usd")).toBe(formatMoney({ value: 1234.5, currency: "usd" }));
    expect(formatCardBilling(1234.5, "usd")).not.toBe(formatCardBilling(1234.5, "clp"));
    expect(cardBillingFormatter("eur")(10)).toBe(formatCardBilling(10, "eur"));
  });
});
