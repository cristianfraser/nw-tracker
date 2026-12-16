import { describe, expect, it } from "vitest";
import { brokerBalancesKind } from "nw-tracker-contracts";
import { decodeFintualPesoBalance, decodeFintualWalletBalance } from "./walletBalance.js";

const wallet = (over: Record<string, unknown> = {}) => ({
  stocksWallet: {
    id: "1",
    balance: { amount: 123.456, currency: "USD" },
    pendingAssetBuysAmount: 10,
    updatedAt: "2097-01-02T15:04:05.000-03:00",
    ...over,
  },
});

describe("decodeFintualWalletBalance", () => {
  it("reads the dollar balance to the cent, the pending buys beside it, and sends as broker.balances", () => {
    const b = decodeFintualWalletBalance(wallet());
    expect(b).toEqual({
      currency: "usd",
      cash: 123.46,
      stated: { pending_asset_buys: 10 },
      stated_at: "2097-01-02T18:04:05.000Z",
    });
    expect(() =>
      brokerBalancesKind.payload.parse({ broker: "fintual", read_at: "2097-01-02T18:05:00Z", balances: [b] })
    ).not.toThrow();
  });

  it("throws on a changed shape or another currency, never reads it as zero", () => {
    expect(() => decodeFintualWalletBalance({})).toThrow(/stocksWallet missing/);
    expect(() => decodeFintualWalletBalance(wallet({ balance: { amount: 1, currency: "CLP" } }))).toThrow(/expected USD/);
    expect(() => decodeFintualWalletBalance(wallet({ balance: { amount: null, currency: "USD" } }))).toThrow(/not a number/);
    expect(() => decodeFintualWalletBalance(wallet({ pendingAssetBuysAmount: undefined }))).toThrow(/pendingAssetBuysAmount/);
    expect(() => decodeFintualWalletBalance(wallet({ updatedAt: "yesterday" }))).toThrow(/updatedAt/);
  });

  it("a wallet without updatedAt is stated without a time", () => {
    expect(decodeFintualWalletBalance(wallet({ updatedAt: null })).stated_at).toBeNull();
  });
});

const pesos = (balance: unknown) => ({ trxClCashBalance: balance });

describe("decodeFintualPesoBalance", () => {
  it("reads whole pesos, sent beside the dollar balance as one broker.balances", () => {
    const b = decodeFintualPesoBalance(pesos({ amountClp: "125000", error: null }));
    expect(b).toEqual({ currency: "clp", cash: 125000, stated: {}, stated_at: null });
    expect(decodeFintualPesoBalance(pesos({ amountClp: "0", error: null })).cash).toBe(0);
    expect(decodeFintualPesoBalance(pesos({ amountClp: "125000.0", error: null })).cash).toBe(125000);
    const usd = decodeFintualWalletBalance(wallet());
    expect(() =>
      brokerBalancesKind.payload.parse({ broker: "fintual", read_at: "2097-01-02T18:05:00Z", balances: [usd, b] })
    ).not.toThrow();
  });

  it("throws on any other shape or a stated error, never reads it as zero", () => {
    expect(() => decodeFintualPesoBalance({})).toThrow(/is not \{ amountClp, error \}/);
    expect(() => decodeFintualPesoBalance(pesos("125000"))).toThrow(/is not \{ amountClp, error \}/);
    expect(() => decodeFintualPesoBalance(pesos([]))).toThrow(/is not \{ amountClp, error \}/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "1" }))).toThrow(/expected amountClp,error/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "1", error: null, currency: "CLP" }))).toThrow(/expected amountClp,error/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: null, error: "unavailable" }))).toThrow(/states an error/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: 125000, error: null }))).toThrow(/not plain digits/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "125.000", error: null }))).toThrow(/not plain digits/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "$125.000", error: null }))).toThrow(/not plain digits/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "", error: null }))).toThrow(/not plain digits/);
    expect(() => decodeFintualPesoBalance(pesos({ amountClp: "125000.5", error: null }))).toThrow(/not whole pesos/);
  });
});
