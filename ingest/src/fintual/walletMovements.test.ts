import { describe, expect, it } from "vitest";
import { fintualWalletListCents } from "nw-tracker-contracts";
import { decodeFintualWalletMovements, fintualWalletPending } from "./walletMovements.js";

const usd = (amount: number) => ({ amount, currency: "USD" });

function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stocksWalletCashInterests: [{ id: "1", date: "2097-10-31", createdAt: "2097-10-31T22:00:00-03:00", amount: 0.41 }],
    stocksWalletDividends: [{ id: "2", date: "2097-10-20", createdAt: "2097-10-20T21:00:00-03:00", netCapital: usd(2.55), asset: { symbol: "ZZWL" } }],
    stocksDomesticBankDeposits: [
      { id: "3", capital: { amount: 95000, currency: "CLP" }, forexOrder: { id: "30", executedAt: "2097-10-02T02:30:00Z", foreignCapital: usd(100) } },
      { id: "4", capital: { amount: 10000, currency: "CLP" }, forexOrder: null },
    ],
    stocksWalletWithdrawals: [{ transactionUuid: "u5", tag: "usd_bank_withdrawal", amount: usd(25), executedAt: "2097-11-03T15:00:00Z" }],
    stocksWalletAssetSubscriptionInstructions: [
      { id: "6", assetOrder: { id: "60", capital: usd(60), asset: { symbol: "ZZWL" }, fulfilledAt: "2097-10-02T14:00:00-03:00", shares: 1.123456789, state: "fulfilled" } },
      { id: "7", assetOrder: { id: "70", capital: usd(9), asset: { symbol: "ZZWL" }, fulfilledAt: null, shares: null, state: "canceled" } },
    ],
    stocksWalletAssetRedemptionInstructions: [
      { id: "8", assetOrder: { id: "80", capital: usd(10), asset: { symbol: "ZZWL" }, fulfilledAt: "2097-10-15T11:00:00-03:00", shares: 0.25, state: "fulfilled" } },
    ],
    stocksWalletCashMergers: [],
    stocksWalletPartialCalls: [],
    stocksWalletCompensations: [],
    stocksPendingDomesticBankWithdrawals: [],
    stocksPendingDivestments: [],
    stocksUsdPaymentsPendingPayments: [],
    stocksWalletReturnOfCapitals: { returnOfCapitals: [] },
    stocksWalletAcatCashActivities: { cashInbounds: [], cashOutbounds: [], fees: [] },
    stocksWalletWarrantExerciseCashActivities: { fees: [], costs: [] },
    ...over,
  };
}

describe("decodeFintualWalletMovements", () => {
  it("decodes every list into positive dollar movements on their Chile day, leaving out what moved no dollars", () => {
    const ms = decodeFintualWalletMovements(answer());
    expect(ms.map((m) => [m.kind, m.occurred_on, m.amount, m.ticker, m.units, m.counter ?? null])).toEqual([
      ["interest", "2097-10-31", 0.41, null, null, null],
      ["dividend", "2097-10-20", 2.55, "ZZWL", null, null],
      // 02:30 UTC is still the evening before in Chile.
      ["deposit", "2097-10-01", 100, null, null, { amount: 95000, currency: "clp" }],
      ["withdrawal", "2097-11-03", 25, null, null, null],
      ["buy", "2097-10-02", 60, "ZZWL", "1.123456789", null],
      ["sell", "2097-10-15", 10, "ZZWL", "0.25", null],
    ]);
    expect(fintualWalletListCents(ms)).toBe(Math.round((0.41 + 2.55 + 100 - 25 - 60 + 10) * 100));
  });

  it("throws on a list the app does not read yet, never leaving it out", () => {
    expect(() => decodeFintualWalletMovements(answer({ stocksWalletCashMergers: [{ id: "9" }] }))).toThrow(/CashMergers is not empty/);
    expect(() => decodeFintualWalletMovements(answer({ stocksWalletAcatCashActivities: { cashInbounds: [{}], cashOutbounds: [], fees: [] } }))).toThrow(/cashInbounds/);
    expect(() => decodeFintualWalletMovements(answer({ stocksWalletWithdrawals: [{ transactionUuid: "x", tag: "other", amount: usd(1), executedAt: "2097-11-03T15:00:00Z" }] }))).toThrow(/tag/);
  });

  it("names what is pending", () => {
    // An order neither filled nor cancelled holds cash the list does not show yet.
    const open = [{ id: "9", assetOrder: { id: "90", capital: usd(5), asset: { symbol: "ZZWL" }, fulfilledAt: null, shares: null, state: "declared" } }];
    expect(fintualWalletPending(answer())).toBeNull();
    expect(fintualWalletPending(answer({ stocksWalletAssetSubscriptionInstructions: open }))).toBe("a buy");
    expect(fintualWalletPending(answer({ stocksWalletAssetRedemptionInstructions: open, stocksPendingDivestments: [{ divestmentOperationUuid: "d" }] }))).toBe("a sale");
    expect(fintualWalletPending(answer({ stocksPendingDomesticBankWithdrawals: [{ id: "w" }], stocksUsdPaymentsPendingPayments: [{ id: "p" }] }))).toBe("a withdrawal and a payment");
  });
});
