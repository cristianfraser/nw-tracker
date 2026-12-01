import { describe, expect, it } from "vitest";
import { printedCuotaFitsPlan, type PlanCuotaFacts } from "./cuotaSplit.js";
import { amountIsPrincipalOrOneCuota } from "../matching/installmentAmount.js";

/**
 * A printed cuota is one of a plan's cuotas when the issuer's split of the plan's total gives it (the
 * regular cuota or the last, which absorbs the remainder) or the statements printed it for the plan
 * — to the coin. The old rule (total ÷ N within one coin) refused correct last cuotas.
 */

const facts = (over: Partial<PlanCuotaFacts>): PlanCuotaFacts => ({
  total: 100_000,
  cuotas: 6,
  split: "floor_last_absorbs",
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
    const f = facts({ total: 100_004, split: "round_half_up_last_absorbs" });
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

describe("amountIsPrincipalOrOneCuota", () => {
  it("a cuota is one the issuer's split gives, to the coin; the principal keeps the listing band", () => {
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_666, "clp", "floor_last_absorbs")).toBe(true);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_670, "clp", "floor_last_absorbs")).toBe(true);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_667, "clp", "floor_last_absorbs")).toBe(false);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 16_000, "clp", "floor_last_absorbs")).toBe(false);
    expect(amountIsPrincipalOrOneCuota(100_000, 6, 100_400, "clp", "floor_last_absorbs")).toBe(true);
  });
});
