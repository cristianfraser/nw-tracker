import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brokerBalancesKind, brokerHoldingsKind } from "nw-tracker-contracts";
import { isRacionalCashResult, isRacionalPositionsResult, racionalCashBalance, racionalHoldings } from "./holdingsRead.js";
import { archiveRacionalHoldings, archiveRacionalRead, decodeStagedRacionalHoldings, listStagedRacionalHoldings, listStagedRacionalReads } from "./stagedReads.js";
import { serverFnResult } from "./appData.js";

/** The cash answer's result, as `serverFnResult` decodes it (synthetic figures). */
const cashResult = {
  totalAmount: 1520.5,
  totalAmountFormatted: "USD 1.520,50",
  buyingPower: 12.34,
  buyingPowerFormatted: "USD 12,34",
  cashInAccount: 12.34,
  cashInAccountFormatted: "USD 12,34",
  cashAvailableForWithdrawal: 10,
  cashAvailableForWithdrawalFormatted: "USD 10,00",
  investedAmount: 1508.16,
  investedAmountFormatted: "USD 1.508,16",
  totalDividends: 3.2,
  totalDividendsFormatted: "USD 3,20",
  totalBoostInterests: 0,
  totalBoostInterestsFormatted: "USD 0,00",
  lastUpdated: "2097-12-15T21:00:00.000Z",
};

const position = (assetId: string, shares: number, printed: string) => ({
  assetId,
  amountUSD: 100,
  amountUSDFormatted: "USD 100,00",
  amountOfShares: shares,
  amountOfSharesFormatted: printed,
  sharePriceOriginalCurrency: 50,
  avgCost: 48.1,
  unrealizedPL: 3.8,
  unrealizedPLPercent: 3.9,
  unrealizedDayPL: -0.5,
  unrealizedDayPLPercent: -0.5,
});

describe("Racional's cash answer", () => {
  it("is recognised by its keys and becomes a dollar balance the contract accepts", () => {
    expect(isRacionalCashResult(cashResult)).toBe(true);
    expect(isRacionalPositionsResult(cashResult)).toBe(false);
    const balance = racionalCashBalance(cashResult);
    expect(balance).toEqual({
      currency: "usd",
      cash: 12.34,
      stated: { cash_in_account: 12.34, buying_power: 12.34, cash_available_for_withdrawal: 10 },
      stated_at: "2097-12-15T21:00:00.000Z",
    });
    expect(() => brokerBalancesKind.payload.parse({ broker: "racional", read_at: "2097-12-15T21:00:00.000Z", balances: [balance] })).not.toThrow();
  });

  it("is decoded from the seroval body the server sends", () => {
    const body = {
      t: 10,
      i: 0,
      p: {
        k: ["result", "error", "context"],
        v: [
          {
            t: 10,
            i: 1,
            p: {
              k: ["cashInAccount", "cashInAccountFormatted", "buyingPower", "buyingPowerFormatted", "cashAvailableForWithdrawal", "cashAvailableForWithdrawalFormatted", "lastUpdated"],
              v: [{ t: 0, s: 0 }, { t: 1, s: "USD 0,00" }, { t: 0, s: 0 }, { t: 1, s: "USD 0,00" }, { t: 0, s: 0 }, { t: 1, s: "USD 0,00" }, { t: 1, s: "2097-12-15T21:00:00.000Z" }],
            },
          },
          { t: 2, s: 0 },
          { t: 2, s: 0 },
        ],
      },
    };
    const result = serverFnResult(body);
    expect(result != null && racionalCashBalance(result).cash).toBe(0);
  });

  it("throws when the number and its rendering disagree, or the rendering is in another currency", () => {
    expect(() => racionalCashBalance({ ...cashResult, cashInAccountFormatted: "USD 12,35" })).toThrow(/disagree/);
    expect(() => racionalCashBalance({ ...cashResult, cashInAccountFormatted: "CLP 12" })).toThrow(/not a dollar amount/);
    expect(() => racionalCashBalance({ ...cashResult, cashInAccount: "12.34" })).toThrow(/not a number/);
    expect(() => racionalCashBalance({ ...cashResult, cashInAccount: 12.345, cashInAccountFormatted: "USD 12,35" })).toThrow(/two decimals/);
  });
});

describe("Racional's positions answer", () => {
  it("becomes the shares per symbol a broker.holdings carries", () => {
    const result = { positions: [position("ZZRA", 1.23456789, "1,23456789"), position("ZZRB", 48.218, "48,21800000")] };
    expect(isRacionalPositionsResult(result)).toBe(true);
    expect(isRacionalCashResult(result)).toBe(false);
    const holdings = racionalHoldings(result);
    expect(holdings).toEqual([
      { symbol: "ZZRA", shares: "1.23456789" },
      { symbol: "ZZRB", shares: "48.218" },
    ]);
    expect(() => brokerHoldingsKind.payload.parse({ broker: "racional", read_at: "2097-12-15T21:00:00.000Z", holdings })).not.toThrow();
    expect(racionalHoldings({ positions: [] })).toEqual([]);
  });

  it("writes a tiny count without an exponent", () => {
    expect(racionalHoldings({ positions: [position("ZZRA", 0.00000001, "0,00000001")] })).toEqual([{ symbol: "ZZRA", shares: "0.00000001" }]);
  });

  it("throws on a missing ticker, a count its rendering contradicts, or a negative count", () => {
    expect(() => racionalHoldings({ positions: [position("", 1, "1,00000000")] })).toThrow(/no ticker/);
    expect(() => racionalHoldings({ positions: [position("zz ra", 1, "1,00000000")] })).toThrow(/no ticker/);
    expect(() => racionalHoldings({ positions: [position("ZZRA", 1, "2,00000000")] })).toThrow(/disagree/);
    expect(() => racionalHoldings({ positions: [position("ZZRA", -1, "-1,00000000")] })).toThrow(/non-negative/);
  });
});

describe("staged Racional cash and shares", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("lists reads oldest first, decodes one and archives it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "racional-holdings-"));
    dirs.push(dir);
    const read = { cash: racionalCashBalance(cashResult), holdings: [{ symbol: "ZZRA", shares: "1.23456789" }] };
    fs.writeFileSync(path.join(dir, "holdings-2097-12-15T21-00-00.json"), JSON.stringify(read));
    fs.writeFileSync(path.join(dir, "holdings-2097-12-14T21-00-00.json"), JSON.stringify(read));
    fs.writeFileSync(path.join(dir, "movements-2097-12-15T21-00-00.json"), "[]");
    const staged = listStagedRacionalHoldings(dir);
    expect(staged.map((s) => s.read_at)).toEqual(["2097-12-14T21:00:00.000Z", "2097-12-15T21:00:00.000Z"]);
    const newest = staged.at(-1);
    if (newest == null) throw new Error("no staged read");
    expect(decodeStagedRacionalHoldings(newest)).toEqual(read);
    archiveRacionalHoldings(newest, dir);
    archiveRacionalHoldings(newest, dir);
    expect(fs.existsSync(path.join(dir, "imported", "holdings-2097-12-15T21-00-00.json"))).toBe(true);
    expect(listStagedRacionalHoldings(dir)).toHaveLength(1);
  });

  it("goes to imported/ with its crawl's movements read, so the import decodes it before sending the movements", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "racional-holdings-"));
    dirs.push(dir);
    const read = { cash: racionalCashBalance(cashResult), holdings: [] };
    fs.writeFileSync(path.join(dir, "holdings-2097-12-15T21-00-00.json"), JSON.stringify(read));
    fs.writeFileSync(path.join(dir, "movements-2097-12-15T21-00-00.json"), "[]");
    const [holdings] = listStagedRacionalHoldings(dir);
    const [movements] = listStagedRacionalReads(dir);
    if (holdings == null || movements == null) throw new Error("not staged");
    const decoded = decodeStagedRacionalHoldings(holdings);
    archiveRacionalRead(movements, dir);
    expect(fs.existsSync(holdings.file)).toBe(false);
    expect(decoded).toEqual(read);
    expect(() => archiveRacionalHoldings(holdings, dir)).not.toThrow();
  });

  it("refuses a staged file that is not a read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "racional-holdings-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "holdings-2097-12-15T21-00-00.json"), JSON.stringify({ cash: null, holdings: [] }));
    const staged = listStagedRacionalHoldings(dir);
    expect(() => decodeStagedRacionalHoldings(staged[0] ?? (() => { throw new Error("none"); })())).toThrow();
  });
});
