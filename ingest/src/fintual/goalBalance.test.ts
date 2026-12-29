import { describe, expect, it } from "vitest";
import { fintualGoalKind } from "nw-tracker-contracts";
import { goalAccruedBalanceQuery, parseFintualGoalAccruedBalance } from "./goalBalance.js";

function portfolio(day: string, entries: { ticker: string; shares: number; amount: number }[]) {
  return {
    closureDate: day,
    portfolioSharesBalance: {
      sharesValuationAmount: entries.reduce((n, e) => n + e.amount, 0),
      sharesBreakdown: entries.map((e) => ({ sharesQuantity: e.shares, ticker: e.ticker })),
      tickerValuationAmountsBreakdown: entries.map((e) => ({ amount: e.amount, ticker: e.ticker })),
    },
  };
}

/** Shape of the 2097-09-20 Reserva response: 100 cuotas already sold, payout still pending. */
const reserveResponse = {
  balance: {
    calculatedAt: "2097-09-17T22:01:13-03:00",
    closureDate: "2097-09-20",
    accruedValuationAmount: 6_000_000,
    invested: {
      closureDate: "2097-09-20",
      sharesValuationAmount: 6_000_000,
      p0: portfolio("2097-09-20", [{ ticker: "CFMFTLVCSA", shares: 4000, amount: 6_000_000 }]),
    },
    pending: {
      calculatedAt: "2097-09-17T22:01:13-03:00",
      pendingFulfillmentDepositsAmount: 0,
      pendingFulfillmentWithdrawalsAmount: 0,
      pendingPaymentWithdrawalsAmount: 150_000,
    },
  },
};

describe("fintualGoalKind", () => {
  it("dispatches by goal_type + regime, whatever their case, and falls back to the generic goal query", () => {
    expect(fintualGoalKind("apv", "a")).toBe("apv_a");
    expect(fintualGoalKind("APV", "B")).toBe("apv_b");
    expect(fintualGoalKind("inbox", null)).toBe("reserve");
    expect(fintualGoalKind("investment", null)).toBe("goal");
    expect(fintualGoalKind(null, null)).toBe("goal");
    expect(fintualGoalKind("apv", "c")).toBe("goal");
  });
});

describe("goalAccruedBalanceQuery", () => {
  it("selects the right /gql root field and id argument per kind", () => {
    expect(goalAccruedBalanceQuery("apv_a").query).toContain("clApvAGoalLatestAccruedBalance(apvAGoalId: $id");
    expect(goalAccruedBalanceQuery("apv_b").query).toContain("clApvBGoalLatestAccruedBalance(apvBGoalId: $id");
    expect(goalAccruedBalanceQuery("reserve").query).toContain("clReserveLatestAccruedBalance(reserveId: $id");
    expect(goalAccruedBalanceQuery("goal").query).toContain("clGoalLatestAccruedBalance(goalId: $id");
  });

  it("aliases the publish day, asks for Fintual's share count and the cash in transit", () => {
    for (const kind of ["apv_a", "apv_b", "reserve", "goal"] as const) {
      const q = goalAccruedBalanceQuery(kind).query;
      expect(q).toContain("closureDate: investmentClosureDate");
      expect(q).toContain("sharesBreakdown { sharesQuantity ticker }");
      expect(q).toContain("pendingPaymentWithdrawalsAmount");
      expect(q).toContain("p0: ");
    }
  });

  it("reads both the user-owned and the state-bonus portfolios of an APV-A goal", () => {
    expect(goalAccruedBalanceQuery("apv_a").query).toContain("p0: userOwnedPortfolioInvestedBalance");
    expect(goalAccruedBalanceQuery("apv_a").query).toContain("p1: stateOwnedPortfolioInvestedBalance");
    expect(goalAccruedBalanceQuery("reserve").query).not.toContain("p1: ");
  });
});

describe("parseFintualGoalAccruedBalance", () => {
  it("reads the publish day, Fintual's own share count and the cash in transit", () => {
    expect(parseFintualGoalAccruedBalance(reserveResponse, "reserva")).toEqual({
      closure_ymd: "2097-09-20",
      accrued_value: 6_000_000,
      shares_value: 6_000_000,
      funds: [{ ticker: "CFMFTLVCSA", shares: 4000, value: 6_000_000 }],
      pending: { deposits: 0, withdrawals_to_sell: 0, withdrawals_to_pay: 150_000 },
    });
  });

  it("reads an empty goal, and one without a state-bonus portfolio", () => {
    const empty = structuredClone(reserveResponse) as { balance: { invested: Record<string, unknown> } };
    empty.balance.invested.p0 = portfolio("2097-09-20", []);
    empty.balance.invested.p1 = null;
    expect(parseFintualGoalAccruedBalance(empty, "empty").funds).toEqual([]);
  });

  it("sums the user-owned and state-owned portfolios of an APV-A goal per ticker", () => {
    const b = parseFintualGoalAccruedBalance(
      {
        balance: {
          closureDate: "2097-09-20",
          accruedValuationAmount: 45_000_000,
          invested: {
            closureDate: "2097-09-20",
            sharesValuationAmount: 45_000_000,
            p0: portfolio("2097-09-20", [{ ticker: "CFMFTLRNV", shares: 8000, amount: 40_000_000 }]),
            p1: portfolio("2097-09-20", [{ ticker: "CFMFTLRNV", shares: 1000, amount: 5_000_000 }]),
          },
          pending: {
            pendingFulfillmentDepositsAmount: 0,
            pendingFulfillmentWithdrawalsAmount: 0,
            pendingPaymentWithdrawalsAmount: 0,
          },
        },
      },
      "apv-a"
    );
    expect(b.funds).toHaveLength(1);
    expect(b.funds[0]!.shares).toBeCloseTo(9000, 4);
    expect(b.funds[0]!.value).toBe(45_000_000);
  });

  it("throws on a portfolio closure day that disagrees with the publish day", () => {
    const bad = structuredClone(reserveResponse);
    bad.balance.invested.p0.closureDate = "2097-09-19";
    expect(() => parseFintualGoalAccruedBalance(bad, "reserva")).toThrow(/closureDate 2097-09-19/);
  });

  it("throws on shares without a valuation entry, and on a missing pending balance", () => {
    const noValuation = structuredClone(reserveResponse);
    noValuation.balance.invested.p0.portfolioSharesBalance.tickerValuationAmountsBreakdown = [];
    expect(() => parseFintualGoalAccruedBalance(noValuation, "reserva")).toThrow(/no valuation entry/);

    const noPending = structuredClone(reserveResponse) as { balance: { pending?: unknown } };
    delete noPending.balance.pending;
    expect(() => parseFintualGoalAccruedBalance(noPending, "reserva")).toThrow(/pending balance missing/);
  });

  it("throws when the response carries no balance at all", () => {
    expect(() => parseFintualGoalAccruedBalance({ balance: null }, "x")).toThrow(/balance missing/);
    expect(() => parseFintualGoalAccruedBalance(undefined, "x")).toThrow(/data missing/);
  });
});
