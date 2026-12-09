import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { convertCurrency, type ConvertSide } from "./rates.js";
import { close, code, must, DAY, qty, rate, ratesWithSpread, seed, SIDES, useSyntheticRateDay, usdBidAsk } from "./test/syntheticRateDay.js";

useSyntheticRateDay();

// A conversion walks pesos (UF, EUR, USD all price in pesos) except EUR/USD, a direct pair.
describe("convertCurrency properties (stored day)", () => {
  it("same currency is the identity and zero converts to zero, on any day and side", () => {
    fc.assert(
      fc.property(code, code, fc.constantFrom(...SIDES), fc.double({ noNaN: true, noDefaultInfinity: true }), (from, to, side, q) => {
        expect(convertCurrency(q, from, from, DAY, { side })).toBe(q);
        expect(convertCurrency(0, from, to, DAY, { side })).toBe(0);
      })
    );
  });

  it("agrees with the stored rows: asset sells at the bid and buys at the ask, debt flips, mid reads the mid", () => {
    fc.assert(
      fc.property(ratesWithSpread, qty, fc.constantFrom(...SIDES), (r, q, side) => {
        seed(r);
        const { bid, ask } = usdBidAsk(r);
        const asset = side === "asset";
        const mid = side === "mid";
        // USD <-> CLP
        close(must(convertCurrency(q, "usd", "clp", DAY, { side })), q * (mid ? r.clpPerUsd : asset ? bid : ask));
        close(must(convertCurrency(q, "clp", "usd", DAY, { side })), q / (mid ? r.clpPerUsd : asset ? ask : bid));
        // The pairs without a spread read their mid on every side
        close(must(convertCurrency(q, "uf", "clp", DAY, { side })), q * r.clpPerUf);
        close(must(convertCurrency(q, "clp", "eur", DAY, { side })), q / r.clpPerEur);
        close(must(convertCurrency(q, "eur", "usd", DAY, { side })), q * r.usdPerEur);
        close(must(convertCurrency(q, "usd", "eur", DAY, { side })), q / r.usdPerEur);
        // A walk through pesos: the dollar hop carries the spread, the UF hop none
        close(must(convertCurrency(q, "uf", "usd", DAY, { side })), (q * r.clpPerUf) / (mid ? r.clpPerUsd : asset ? ask : bid));
        close(must(convertCurrency(q, "usd", "uf", DAY, { side })), (q * (mid ? r.clpPerUsd : asset ? bid : ask)) / r.clpPerUf);
        // UF <-> EUR walks through pesos (neither pair has USD in common)
        close(must(convertCurrency(q, "uf", "eur", DAY, { side })), (q * r.clpPerUf) / r.clpPerEur);
      })
    );
  });

  it("the direct EUR/CLP pair and the walk EUR -> USD -> CLP agree at the mid when the rows are consistent", () => {
    fc.assert(
      fc.property(rate(300, 1500), rate(0.5, 2), qty, (clpPerUsd, usdPerEur, q) => {
        seed({ clpPerUsd, clpPerUf: 40_000, clpPerEur: clpPerUsd * usdPerEur, usdPerEur, bidAsk: null });
        const direct = must(convertCurrency(q, "eur", "clp", DAY, { side: "mid" }));
        const viaUsd = must(convertCurrency(must(convertCurrency(q, "eur", "usd", DAY, { side: "mid" })), "usd", "clp", DAY, { side: "mid" }));
        close(direct, viaUsd);
      })
    );
  });

  it("a round trip A -> B -> A on one day never gains for an asset, never loses for a debt, and is exact at the mid", () => {
    fc.assert(
      fc.property(ratesWithSpread, code, code, qty, (r, a, b, q) => {
        fc.pre(a !== b);
        seed(r);
        const trip = (side: ConvertSide): number => {
          const there = must(convertCurrency(q, a, b, DAY, { side }));
          return must(convertCurrency(there, b, a, DAY, { side }));
        };
        const slack = 1e-9 * q;
        expect(trip("asset")).toBeLessThanOrEqual(q + slack);
        expect(trip("debt")).toBeGreaterThanOrEqual(q - slack);
        close(trip("mid"), q);
        // Only a walk with a USD/CLP hop has a spread (EUR/USD and the pesos pairs read the mid on every side)
        const hasSpread = (a === "usd" || b === "usd") && !(a === "eur" || b === "eur");
        if (!hasSpread) {
          close(trip("asset"), q);
          close(trip("debt"), q);
        }
      })
    );
  });

  it("the debt side mirrors the asset side: asset <= mid <= debt, and a debt's inverse is the other direction's asset", () => {
    fc.assert(
      fc.property(ratesWithSpread, code, code, qty, (r, a, b, q) => {
        fc.pre(a !== b);
        seed(r);
        const at = (side: ConvertSide): number => must(convertCurrency(q, a, b, DAY, { side }));
        const eps = 1e-9 * at("mid");
        expect(at("asset")).toBeLessThanOrEqual(at("mid") + eps);
        expect(at("mid")).toBeLessThanOrEqual(at("debt") + eps);
        // What a debt of q costs to close in b, held as an asset in b and turned back, is q again
        const debtInB = must(convertCurrency(q, a, b, DAY, { side: "debt" }));
        const backAsAsset = must(convertCurrency(debtInB, b, a, DAY, { side: "asset" }));
        close(backAsAsset, q);
      })
    );
  });

  it("is linear in the amount", () => {
    fc.assert(
      fc.property(ratesWithSpread, code, code, fc.constantFrom(...SIDES), qty, qty, fc.integer({ min: 1, max: 50 }), (r, a, b, side, x, y, k) => {
        seed(r);
        const f = (v: number): number => must(convertCurrency(v, a, b, DAY, { side }));
        close(f(x + y), f(x) + f(y));
        close(f(k * x), k * f(x));
        close(f(-x), -f(x));
      })
    );
  });
});

