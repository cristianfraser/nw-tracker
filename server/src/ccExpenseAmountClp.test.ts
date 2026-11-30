import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { storedPairRate } from "./rates.js";
import {
  cardLineFrameAmountAtStoredRate,
  cardLineNativeAmount,
  debtCardLineFrameAmount,
  debtFrameAmount,
  debtFramePerUnit,
  debtFrameRates,
} from "./ccExpenseAmountClp.js";

/** Rate days this file owns (far before any generated history), removed afterwards. */
const FX_DAY = "1998-03-10";
const NO_RATE_DAY = "1990-01-01";

beforeAll(() => {
  db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 920)`).run(FX_DAY);
  db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES (?, 1010)`).run(FX_DAY);
  db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'vitest')`).run(FX_DAY);
});

afterAll(() => {
  db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(FX_DAY);
  db.prepare(`DELETE FROM eur_daily WHERE date = ?`).run(FX_DAY);
  db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date = ?`).run(FX_DAY);
});

describe("cardLineNativeAmount", () => {
  it("reads a cuota line's cuota and any other line's amount, in the line's currency", () => {
    expect(cardLineNativeAmount({ installment_flag: 1, amount: 881_134, currency: "clp", cuota_amount: 73_428 })).toEqual({
      amount: 73_428,
      currency: "clp",
    });
    expect(cardLineNativeAmount({ installment_flag: 0, amount: 4.53, currency: "usd", cuota_amount: null })).toEqual({
      amount: 4.53,
      currency: "usd",
    });
    expect(cardLineNativeAmount({ installment_flag: 0, amount: 12.5, currency: "eur", cuota_amount: null })).toEqual({
      amount: 12.5,
      currency: "eur",
    });
  });

  it("is null for a line that bills nothing", () => {
    expect(cardLineNativeAmount({ installment_flag: 0, amount: 0, currency: "usd", cuota_amount: null })).toBeNull();
    expect(cardLineNativeAmount({ installment_flag: 1, amount: 500, currency: "clp", cuota_amount: null })).toBeNull();
  });
});

describe("cardLineFrameAmountAtStoredRate", () => {
  it("keeps a peso line's pesos", () => {
    expect(cardLineFrameAmountAtStoredRate({ installment_flag: 0, amount: -394_140, currency: "clp", cuota_amount: null }, "clp", FX_DAY)).toBe(
      -394_140
    );
  });

  it("converts a dollar and a euro line at the stored close of the day", () => {
    expect(cardLineFrameAmountAtStoredRate({ installment_flag: 0, amount: 68.29, currency: "usd", cuota_amount: null }, "clp", FX_DAY)).toBe(
      Math.round(68.29 * storedPairRate("usd", "clp", FX_DAY)!.mid)
    );
    expect(cardLineFrameAmountAtStoredRate({ installment_flag: 1, amount: 50, currency: "eur", cuota_amount: 25 }, "clp", FX_DAY)).toBe(25_250);
  });

  it("is null when no rate is on file: a line that cannot be priced matches nothing", () => {
    expect(cardLineFrameAmountAtStoredRate({ installment_flag: 0, amount: 10, currency: "usd", cuota_amount: null }, "clp", NO_RATE_DAY)).toBeNull();
  });
});

describe("the statement debt frame", () => {
  it("is one path for every currency: the stored close, or the stand-in rate of a split pass", () => {
    expect(debtFramePerUnit("clp", "clp", null)).toBe(1);
    expect(debtFramePerUnit("usd", "clp", FX_DAY)).toBe(920);
    expect(debtFramePerUnit("eur", "clp", FX_DAY)).toBe(1010);
    const split = debtFrameRates([
      ["usd", 1000],
      ["eur", 1100],
    ]);
    expect(debtFramePerUnit("usd", "clp", FX_DAY, split)).toBe(1000);
    expect(debtFramePerUnit("eur", "clp", NO_RATE_DAY, split)).toBe(1100);
    expect(debtFramePerUnit("usd", "clp", NO_RATE_DAY)).toBeNull();
  });

  it("values zero as zero and throws on an amount with no rate", () => {
    expect(debtFrameAmount(0, "eur", "clp", NO_RATE_DAY, undefined, "test amount")).toBe(0);
    expect(debtFrameAmount(10, "eur", "clp", FX_DAY, undefined, "test amount")).toBe(10_100);
    expect(() => debtFrameAmount(10, "eur", "clp", NO_RATE_DAY, undefined, "test amount")).toThrow(/test amount: no EUR\/CLP rate/);
    expect(() => debtFrameAmount(10, "usd", "clp", null, undefined, "test amount")).toThrow(/no USD\/CLP rate/);
  });

  it("a debt sum's line is null only when it bills nothing; a foreign line with no rate throws", () => {
    const line = (amount: number, currency: string) => ({ installment_flag: 0, amount, currency, cuota_amount: null });
    expect(debtCardLineFrameAmount(line(0, "usd"), "clp", NO_RATE_DAY, undefined, "test line")).toBeNull();
    expect(debtCardLineFrameAmount(line(1500, "clp"), "clp", NO_RATE_DAY, undefined, "test line")).toBe(1500);
    expect(debtCardLineFrameAmount(line(-2, "usd"), "clp", FX_DAY, undefined, "test line")).toBe(-1840);
    expect(() => debtCardLineFrameAmount(line(3, "eur"), "clp", NO_RATE_DAY, undefined, "test line")).toThrow(/test line/);
  });
});

describe("the statement debt frame in a frame other than pesos", () => {
  const line = (amount: number, currency: string) => ({ installment_flag: 0, amount, currency, cuota_amount: null });

  it("a dollar frame: its own lines count as they are, a euro and a peso side convert into dollars", () => {
    expect(debtFramePerUnit("usd", "usd", null)).toBe(1);
    expect(debtFramePerUnit("eur", "usd", FX_DAY)).toBe(1.1);
    expect(debtFramePerUnit("clp", "usd", FX_DAY)).toBeCloseTo(1 / 920, 12);
    expect(debtCardLineFrameAmount(line(12.3, "usd"), "usd", NO_RATE_DAY, undefined, "test line")).toBe(12.3);
    // To the cent, the frame's coin.
    expect(debtFrameAmount(10.25, "eur", "usd", FX_DAY, undefined, "test amount")).toBe(11.28);
    expect(debtCardLineFrameAmount(line(1500, "clp"), "usd", FX_DAY, undefined, "test line")).toBe(1.63);
    expect(cardLineFrameAmountAtStoredRate(line(-1500, "clp"), "usd", FX_DAY)).toBe(-1.63);
    expect(() => debtFrameAmount(10, "eur", "usd", NO_RATE_DAY, undefined, "test amount")).toThrow(/test amount: no EUR\/USD rate/);
  });

  it("a euro frame: dollars and pesos convert into euros; a split pass's stand-in rates are euros per unit", () => {
    expect(debtFrameAmount(10, "usd", "eur", FX_DAY, undefined, "test amount")).toBe(9.09);
    expect(debtFrameAmount(1010, "clp", "eur", FX_DAY, undefined, "test amount")).toBe(1);
    const split = debtFrameRates([["usd", 1000]]);
    expect(debtFrameAmount(2.5, "usd", "eur", NO_RATE_DAY, split, "test amount")).toBe(2500);
    expect(debtFrameAmount(4.2, "eur", "eur", NO_RATE_DAY, split, "test amount")).toBe(4.2);
  });
});
