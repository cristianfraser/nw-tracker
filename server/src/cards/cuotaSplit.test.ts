import { describe, expect, it } from "vitest";
import { printedCuotaFitsPlan, splitPrincipalIntoCuotaAmounts, type PlanCuotaFacts } from "./cuotaSplit.js";
import { amountIsPrincipalOrOneCuota } from "../matching/installmentAmount.js";
import type { CcCuotaSplitRule } from "./cuotaSplit.js";

const FLOOR: CcCuotaSplitRule = { split: "floor_last_absorbs", evidenced: true };

/**
 * A printed cuota is one of a plan's cuotas when the issuer's split of the plan's total gives it (the
 * regular cuota or the last, which absorbs the remainder) or the statements printed it for the plan
 * — to the coin. The old rule (total ÷ N within one coin) refused correct last cuotas.
 */

const facts = (over: Partial<PlanCuotaFacts>): PlanCuotaFacts => ({
  total: 100_000,
  cuotas: 6,
  split: { split: "floor_last_absorbs", evidenced: true },
  printedCuotas: [],
  ...over,
});

describe("printedCuotaFitsPlan", () => {
  it("floor split: the regular cuota and the last fit, a peso off does not", () => {
    // 100.000 in 6: five of 16.666 and a last of 16.670 — four pesos from total ÷ N.
    const f = facts({});
    expect(printedCuotaFitsPlan(f, 16_666, 0)).toBe(true);
    expect(printedCuotaFitsPlan(f, 16_670, 0)).toBe(true);
    expect(printedCuotaFitsPlan(f, 16_667, 0)).toBe(false);
    expect(printedCuotaFitsPlan(f, 16_671, 0)).toBe(false);
  });

  it("round-half-up split: the regular cuota and the last fit, a peso off does not", () => {
    // 100.004 in 6: five of 16.667 and a last of 16.669.
    const f = facts({ total: 100_004, split: { split: "round_half_up_last_absorbs", evidenced: true } });
    expect(printedCuotaFitsPlan(f, 16_667, 0)).toBe(true);
    expect(printedCuotaFitsPlan(f, 16_669, 0)).toBe(true);
    expect(printedCuotaFitsPlan(f, 16_668, 0)).toBe(false);
  });

  it("in cents: the last cuota of a dollar plan fits, a cent off does not", () => {
    const f = facts({ total: 1000.01, cuotas: 3 });
    expect(printedCuotaFitsPlan(f, 333.33, 2)).toBe(true);
    expect(printedCuotaFitsPlan(f, 333.35, 2)).toBe(true);
    expect(printedCuotaFitsPlan(f, 333.34, 2)).toBe(false);
  });

  it("an interest plan's printed cuota fits through the cuotas printed for it", () => {
    // Principal 90.000 in 3, printed cuotas of 31.500: no split of 90.000 gives them.
    expect(printedCuotaFitsPlan(facts({ total: 90_000, cuotas: 3 }), 31_500, 0)).toBe(false);
    expect(printedCuotaFitsPlan(facts({ total: 90_000, cuotas: 3, printedCuotas: [31_500, 31_500] }), 31_500, 0)).toBe(true);
  });
});

describe("an issuer whose split is not evidenced", () => {
  it("matches a cuota of either split: the unverified default is not the only way in", () => {
    // 100.005 in 6: floor 16.667 ×5 + 16.670, half up 16.668 ×5 + 16.665.
    const unverified = facts({ total: 100_005, split: { split: "floor_last_absorbs", evidenced: false } });
    for (const c of [16_667, 16_670, 16_668, 16_665]) expect(printedCuotaFitsPlan(unverified, c, 0)).toBe(true);
    expect(printedCuotaFitsPlan(unverified, 16_669, 0)).toBe(false);
    const evidenced = facts({ total: 100_005 });
    expect(printedCuotaFitsPlan(evidenced, 16_668, 0)).toBe(false);
  });
});

describe("splitPrincipalIntoCuotaAmounts", () => {
  it("throws on a principal that cannot be split into N positive cuotas", () => {
    // Half up, 2 coins in 4: 1, 1, 1 and a last of −1.
    expect(() => splitPrincipalIntoCuotaAmounts(2, 4, 0, "round_half_up_last_absorbs")).toThrow(/cannot be split/);
    // Floor, 3 coins in 4: 0, 0, 0, 3.
    expect(() => splitPrincipalIntoCuotaAmounts(3, 4, 0, "floor_last_absorbs")).toThrow(/cannot be split/);
    // Half up, 6 coins in 4: 2, 2, 2 and a last of 0.
    expect(() => splitPrincipalIntoCuotaAmounts(6, 4, 0, "round_half_up_last_absorbs")).toThrow(/cannot be split/);
    expect(splitPrincipalIntoCuotaAmounts(4, 4, 0, "round_half_up_last_absorbs")).toEqual([1, 1, 1, 1]);
    expect(splitPrincipalIntoCuotaAmounts(0.07, 3, 2, "floor_last_absorbs")).toEqual([0.02, 0.02, 0.03]);
  });
});

describe("amountIsPrincipalOrOneCuota", () => {
  it("a cuota is one the issuer's split gives, to the coin; the principal keeps the listing band", () => {
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_666, "clp", FLOOR, [])).toBe(true);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_670, "clp", FLOOR, [])).toBe(true);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_667, "clp", FLOOR, [])).toBe(false);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_000, "clp", FLOOR, [])).toBe(false);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 100_400, "clp", FLOOR, [])).toBe(true);
  });
});
