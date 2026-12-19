import { describe, expect, it } from "vitest";
import { emptyCcOwed, roundCcOwed, sumCcOwed } from "./ccBillingBalances.js";
import { judgeBankCupo, type BankCupoSnapshot } from "./ccBankCupoCheck.js";
import { assembleCcOwedByCurrency, ccOwedTotalIn, type CcOwedByCurrency } from "./ccOwedByCurrency.js";
import { ccOwedValueClpOrThrowWith, ccOwedValueClpWith } from "./ccOwedWalk.js";

// A card whose billing frame is not pesos (docs/history/card-billing-frame-plan.md): dollars, with a euro
// side. Every function here takes the frame or the owed map as input, so no card row is needed.

describe("the owed map in a dollar frame", () => {
  it("seeds, rounds and sums with the frame first and no peso entry", () => {
    expect(emptyCcOwed("usd")).toEqual({ usd: 0 });
    const rounded = roundCcOwed("usd", { eur: 10.004, usd: 1.236 });
    expect(rounded).toEqual({ usd: 1.24, eur: 10 });
    expect(Object.keys(rounded)).toEqual(["usd", "eur"]);
    const sum = sumCcOwed("usd", { eur: 5.5 }, { usd: 0.1, eur: 0.2 });
    expect(sum).toEqual({ usd: 0.1, eur: 5.7 });
    expect(Object.keys(sum)).toEqual(["usd", "eur"]);
    expect("clp" in sum).toBe(false);
  });
});

describe("the peso value of an owed map", () => {
  const rates: Record<string, number> = { usd: 950.5, eur: 1020.25 };
  const rateOf = (c: string) => rates[c] ?? null;

  it("converts each sub-balance on its own, a peso one at 1", () => {
    expect(ccOwedValueClpWith({ usd: 100.01, eur: -20.5 }, rateOf)).toBe(Math.round(100.01 * 950.5 - 20.5 * 1020.25));
    expect(ccOwedValueClpWith({ clp: 1_000, usd: 2 }, (c) => (c === "clp" ? 1 : rateOf(c)))).toBe(1_000 + 1_901);
  });

  it("reads each sub-balance's side from its sign", () => {
    const seen: [string, number][] = [];
    ccOwedValueClpWith({ usd: 10, eur: -3 }, (c, q) => {
      seen.push([c, q]);
      return 1;
    });
    expect(seen).toEqual([
      ["usd", 10],
      ["eur", -3],
    ]);
  });

  it("is null, or throws naming the currency, when a sub-balance has no rate; a zero one needs none", () => {
    const usdOnly = (c: string) => (c === "usd" ? 950 : null);
    expect(ccOwedValueClpWith({ usd: 1, eur: 2 }, usdOnly)).toBeNull();
    expect(() => ccOwedValueClpOrThrowWith({ usd: 1, eur: 2 }, usdOnly, "card 1 2026-11-30")).toThrow(/card 1 2026-11-30.*2 eur/);
    expect(ccOwedValueClpOrThrowWith({ usd: 1, eur: 0 }, usdOnly, "card 1")).toBe(950);
  });
});

function dollarCardOwed(): CcOwedByCurrency {
  return assembleCcOwedByCurrency({
    account_id: 1,
    last_closed_billing_month: "2026-10",
    close_iso: "2026-10-25",
    frame: "usd",
    streams: ["usd", "eur"],
    facturado: new Map([
      ["usd", 1_200.5],
      ["eur", 40],
    ]),
    lines: [
      { currency: "usd", amount: 10.004 },
      { currency: "usd", amount: -0.1 },
      { currency: "eur", amount: 2.25 },
      { currency: "eur", amount: 0.001 },
    ],
    installment_remainder: { amount: 300, cuotas: 3 },
  });
}

describe("ccOwedByCurrency's assembly in a dollar frame with a euro side", () => {
  it("puts the frame stream in dollars first and the euros as a stream of the same shape, nothing in pesos", () => {
    const owed = dollarCardOwed();
    expect(owed.frame_currency).toBe("usd");
    expect(owed.streams[0]).toEqual({
      currency: "usd",
      facturado: 1_200.5,
      installment_remainder: 300,
      remaining_cuotas: 3,
      // Each frame line to the cent first, as the bank books it.
      open_cycle_lines: 9.9,
      total: 1_510.4,
    });
    expect(owed.streams.slice(1)).toEqual([
      { currency: "eur", facturado: 40, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 2.25, total: 42.25 },
    ]);
    expect(JSON.stringify(owed)).not.toContain("clp");
    expect(ccOwedTotalIn(owed, "usd")).toBe(1_510.4);
    expect(ccOwedTotalIn(owed, "eur")).toBe(42.25);
    expect(ccOwedTotalIn(owed, "clp")).toBe(0);
  });

  it("seeds every stream of the card, even at zero, and none before the first close", () => {
    const owed = assembleCcOwedByCurrency({
      account_id: 1,
      last_closed_billing_month: null,
      close_iso: null,
      frame: "usd",
      streams: ["usd", "eur"],
      facturado: new Map(),
      lines: [],
      installment_remainder: { amount: 0, cuotas: 0 },
    });
    const zero = { facturado: 0, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 0, total: 0 };
    expect(owed.streams).toEqual([
      { currency: "usd", ...zero },
      { currency: "eur", ...zero },
    ]);
  });
});

describe("judgeBankCupo on a dollar-frame card", () => {
  const snapshot = (currency: string, used: number): BankCupoSnapshot => ({
    id: 1,
    account_id: 1,
    currency,
    observed_at: "2026-10-30T12:00:00Z",
    plastic_last4: "0000",
    cupo_total: 5_000,
    cupo_utilizado: used,
    cupo_disponible: 5_000 - used,
    feed_close_iso: "2026-10-25",
  });

  it("compares a dollar snapshot with the frame block, to the cent", () => {
    expect(judgeBankCupo(snapshot("usd", 1_510.4), dollarCardOwed())).toEqual({
      status: "ok",
      app_owed: 1_510.4,
      diff: 0,
      tolerance: 0,
      reason: null,
    });
    expect(judgeBankCupo(snapshot("usd", 1_510.39), dollarCardOwed())).toMatchObject({ status: "mismatch", diff: 0.01 });
  });

  it("compares a euro snapshot with the euro side", () => {
    expect(judgeBankCupo(snapshot("eur", 42.25), dollarCardOwed())).toMatchObject({ status: "ok", app_owed: 42.25, diff: 0 });
    expect(judgeBankCupo(snapshot("eur", 40), dollarCardOwed())).toMatchObject({ status: "mismatch", app_owed: 42.25, diff: 2.25 });
  });

  it("is indeterminate when the feed states another close", () => {
    expect(judgeBankCupo({ ...snapshot("usd", 1), feed_close_iso: "2026-09-25" }, dollarCardOwed())).toMatchObject({
      status: "indeterminate",
      app_owed: null,
    });
  });
});
