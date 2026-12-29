import { describe, expect, it } from "vitest";
import { expectedGoalsApiNavClp, fintualGoalFundPrice, type FintualGoalAccruedBalance } from "./fintualRealAssetNav.js";

const balance = (funds: FintualGoalAccruedBalance["funds"], payout = 0): FintualGoalAccruedBalance => {
  const worth = funds.reduce((n, f) => n + f.valuationClp, 0);
  return {
    closureYmd: "2097-09-20",
    accruedValuationClp: worth,
    sharesValuationClp: worth,
    funds,
    pending: { fulfillmentDepositsClp: 0, fulfillmentWithdrawalsClp: 0, paymentWithdrawalsClp: payout },
  };
};

describe("fintualGoalFundPrice", () => {
  it("prices the fund from Fintual's own share count, not the ledger's", () => {
    // 100 cuotas already sold, their payout still pending.
    const b = balance([{ ticker: "CFMFTLVCSA", shares: 4000, valuationClp: 6_000_000 }], 150_000);
    const price = fintualGoalFundPrice(b, "reserva");
    expect(price?.ticker).toBe("CFMFTLVCSA");
    expect(price?.fundPriceClp).toBeCloseTo(1500, 4);
    // The ledger still holds the sold cuotas until payday: 4100 × price ≈ the goals-API nav.
    expect(Math.round(4100 * price!.fundPriceClp)).toBe(6_150_000);
    expect(expectedGoalsApiNavClp(b)).toBe(6_150_000);
  });

  it("has no price for an empty goal, and refuses one holding several funds (one fund series per account)", () => {
    expect(fintualGoalFundPrice(balance([]), "empty")).toBeNull();
    const mixed = balance([{ ticker: "AAA", shares: 1, valuationClp: 100 }, { ticker: "BBB", shares: 2, valuationClp: 200 }]);
    expect(() => fintualGoalFundPrice(mixed, "mixed")).toThrow(/holds 2 funds/);
  });
});
