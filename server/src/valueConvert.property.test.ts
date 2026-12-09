import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { convertCurrency } from "./rates.js";
import { clpToUnitAt, convertValue, type ValueSide } from "./valueConvert.js";
import { close, code, must, DAY, HALF_SPREAD, qty, rate, ratesWithSpread, seed, useSyntheticRateDay } from "./test/syntheticRateDay.js";

useSyntheticRateDay();

describe("convertValue / clpToUnitAt properties (past day, history-tier memo)", () => {
  it("a past-day value equals the direct conversion at its side, whichever side the memo met first", () => {
    fc.assert(
      fc.property(ratesWithSpread, code, code, qty, fc.constantFrom<ValueSide[]>(["asset", "debt"], ["debt", "asset"]), (r, a, b, q, sides) => {
        seed(r);
        // Both sides in one day's memo: a rate stored for one side must never answer the other
        for (const side of sides) {
          const direct = convertCurrency(q, a, b, DAY, { side });
          const value = convertValue(q, a, b, DAY, side);
          if (direct === null || value === null) {
            expect(value).toBe(direct);
            continue;
          }
          close(value, direct);
          // pesos to a unit goes through the same seam
          if (a === "clp") close(must(clpToUnitAt(q, DAY, b, { side })), direct);
        }
      })
    );
  });

  it("a value of zero or in its own currency is returned untouched", () => {
    fc.assert(
      fc.property(code, code, fc.constantFrom<ValueSide>("asset", "debt"), qty, (a, b, side, q) => {
        expect(convertValue(q, a, a, DAY, side)).toBe(q);
        expect(convertValue(0, a, b, DAY, side)).toBe(0);
      })
    );
  });
});

describe("convertValue memo", () => {
  it("a stored rate rewritten after a value was read is read anew, with no hand-made cache clear", () => {
    fc.assert(
      fc.property(rate(300, 1500), rate(300, 1500), qty, (first, second, q) => {
        seed({ clpPerUsd: first, clpPerUf: 40_000, clpPerEur: 1000, usdPerEur: 1.1, bidAsk: null });
        close(must(convertValue(q, "usd", "clp", DAY, "asset")), q * (first - HALF_SPREAD));
        db.prepare(`UPDATE fx_daily SET clp_per_usd = ? WHERE date = ?`).run(second, DAY);
        close(must(convertValue(q, "usd", "clp", DAY, "asset")), q * (second - HALF_SPREAD));
      })
    );
  });
});
