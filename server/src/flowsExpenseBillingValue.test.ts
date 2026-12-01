import { describe, expect, it } from "vitest";
import { cardLineBillingValue, otherStreamAtFacturacionRate } from "./flowsExpenses.js";
import { facturacionLineTotals } from "./flowsExpenseLineLists.js";

/** A one-shot statement line in its own currency. */
const oneShot = (amount: number, currency: string) => ({ installment_flag: 0, amount, currency, cuota_amount: null });

describe("a card line's billing value in a dollar frame", () => {
  // Euros into the dollar frame at the facturación's rate (dollars per euro), as its row carries it.
  const eurRate = { frame_per_unit: 1.0853, source: "paid" as const };
  const toFrame = (amount: number, currency: string) => {
    if (currency !== "eur") throw new Error(`no ${currency} rate in this test`);
    return otherStreamAtFacturacionRate(amount, eurRate);
  };

  it("is a dollar line's own amount", () => {
    expect(cardLineBillingValue(oneShot(42.17, "usd"), "usd", toFrame)).toEqual({
      billing: { value: 42.17, currency: "usd" },
      rate_source: "native",
    });
  });

  it("is a euro line at its facturación's rate, rounded to the cent", () => {
    // 40,50 € × 1,0853 = 43,95465 → US$43,95.
    expect(cardLineBillingValue(oneShot(40.5, "eur"), "usd", toFrame)).toEqual({
      billing: { value: 43.95, currency: "usd" },
      rate_source: "paid",
    });
  });

  it("reads a cuota line's cuota and bills nothing for a zero line", () => {
    expect(cardLineBillingValue({ installment_flag: 1, amount: 300, currency: "usd", cuota_amount: 25.5 }, "usd", toFrame)).toEqual({
      billing: { value: 25.5, currency: "usd" },
      rate_source: "native",
    });
    expect(cardLineBillingValue(oneShot(0, "usd"), "usd", toFrame)).toBeNull();
  });
});

describe("facturación section totals", () => {
  const line = (id: number, value: number, flags: { abono?: true; is_financing_cost?: true } = {}) => ({
    statement_line_id: id,
    billing_value: { value, currency: "usd" },
    ...flags,
  });

  it("adds each section's billing values in the card's frame, to the cent", () => {
    const totals = facturacionLineTotals(
      [line(1, 12.1), line(2, 30.2), line(3, 4.99, { is_financing_cost: true }), line(4, -50.03, { abono: true }), line(5, 0.1)],
      "usd"
    );
    expect(totals).toEqual({
      gastos: { value: 42.4, currency: "usd" },
      financing_cost: { value: 4.99, currency: "usd" },
      abonos: { value: -50.03, currency: "usd" },
    });
  });

  it("refuses a line in another currency than the frame", () => {
    expect(() => facturacionLineTotals([{ statement_line_id: 9, billing_value: { value: 1, currency: "clp" } }], "usd")).toThrow(
      /billing value clp, the card bills in usd/
    );
  });
});
