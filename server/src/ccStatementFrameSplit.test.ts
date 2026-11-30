/**
 * The arithmetic of the statement-frame split (`splitStatementFrameByCurrency`, the pure core of
 * `ccStatementOwedByCurrencyByMonth`) in a billing frame other than pesos (docs/card-billing-frame-plan.md,
 * wave 2): the frame is the residual to its coin, every other currency the slope of its leg.
 */
import { describe, expect, it } from "vitest";
import { roundToCurrency } from "./displayUnits.js";
import { SPLIT_RATES, splitStatementFrameByCurrency } from "./ccBillingViews.js";

/** A month's balance in a dollar frame: dollars plus euros and pesos at their stand-in rates, to the cent. */
function dollarFrameBalance(parts: { usd: number; eur: number; clp: number }, eurRate: number, clpRate: number): number {
  return roundToCurrency(parts.usd + parts.eur * eurRate + parts.clp * clpRate, "usd");
}

describe("the statement-frame split in a dollar frame", () => {
  const months = new Map([
    ["2026-09", { usd: 1234.57, eur: 0.07, clp: 15_000 }],
    ["2026-10", { usd: -12.3, eur: 410.25, clp: 0 }],
  ]);
  const at = (eurRate: number, clpRate: number) =>
    new Map([...months].map(([m, p]) => [m, dollarFrameBalance(p, eurRate, clpRate)]));
  const [lo, mid, hi] = SPLIT_RATES;

  it("leaves dollars as the residual to the cent and reads each foreign side from its slope", () => {
    const split = splitStatementFrameByCurrency(
      "usd",
      at(mid, mid),
      [
        { currency: "eur", lo: at(lo, mid), hi: at(hi, mid) },
        { currency: "clp", lo: at(mid, lo), hi: at(mid, hi) },
      ],
      "test card"
    );
    expect(split.get("2026-09")).toEqual({ usd: 1234.57, eur: 0.07, clp: 15_000 });
    expect(split.get("2026-10")).toEqual({ usd: -12.3, eur: 410.25, clp: 0 });
    expect(Object.keys(split.get("2026-09")!)[0]).toBe("usd");
  });

  it("throws when the balance is not affine in a rate", () => {
    const bent = at(hi, mid);
    bent.set("2026-09", bent.get("2026-09")! + 0.01);
    expect(() =>
      splitStatementFrameByCurrency("usd", at(mid, mid), [{ currency: "eur", lo: at(lo, mid), hi: bent }], "test card")
    ).toThrow(/test card 2026-09: the statement-frame balance is not affine in the EUR rate/);
  });

  it("throws when a month is missing from one pass", () => {
    const short = at(lo, mid);
    short.delete("2026-10");
    expect(() =>
      splitStatementFrameByCurrency("usd", at(mid, mid), [{ currency: "eur", lo: short, hi: at(hi, mid) }], "test card")
    ).toThrow(/test card 2026-10: the statement frame has the month at one rate and not another/);
  });
});
