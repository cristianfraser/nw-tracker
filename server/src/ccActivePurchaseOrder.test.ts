import { describe, expect, it } from "vitest";
import {
  activePurchaseFirstDueYm,
  activePurchaseLastDueYm,
  compareActivePurchases,
  compareCompletedPurchases,
  sortActivePurchases,
  sortCuotaLinesInActiveOrder,
  type CcActivePurchaseOrderKey,
} from "./ccActivePurchaseOrder.js";

function plan(
  label: string,
  remaining_installments: number,
  first_due_month: string,
  installment_count = 3
): CcActivePurchaseOrderKey {
  return { label, remaining_installments, first_due_month, installment_count, purchase_date: null, principal: 1000 };
}

describe("activePurchaseFirstDueYm", () => {
  it("is the plan's first-due month when parseable, else null", () => {
    expect(activePurchaseFirstDueYm(plan("A", 3, "2026-10"))).toBe("2026-10");
    expect(activePurchaseFirstDueYm(plan("A", 3, ""))).toBeNull();
    expect(activePurchaseFirstDueYm(plan("A", 3, "2026-13"))).toBeNull();
  });
});

describe("activePurchaseLastDueYm", () => {
  it("is the first-cuota month plus the count less one, across a year end", () => {
    expect(activePurchaseLastDueYm(plan("A", 3, "2026-11", 3))).toBe("2027-01");
    expect(activePurchaseLastDueYm(plan("A", 1, "2025-12", 12))).toBe("2026-11");
    expect(activePurchaseLastDueYm(plan("A", 3, "", 3))).toBeNull();
  });
});

describe("two plans of one name", () => {
  it("read by their day and amount, whichever was filed first", () => {
    const at = (purchase_date: string, principal: number) => ({ ...plan("ZZ SHOP", 0, "2026-10"), purchase_month: "2026-09", purchase_date, principal });
    const plans = [at("2026-09-03", 500), at("2026-09-03", 900), at("2026-09-01", 100)];
    const want = [plans[2], plans[1], plans[0]];
    for (const filed of [plans, [...plans].reverse()]) {
      expect(sortActivePurchases(filed)).toEqual(want);
      expect([...filed].sort(compareCompletedPurchases)).toEqual(want);
    }
  });
});

describe("compareActivePurchases", () => {
  it("breaks a tie on the remaining count by the month the last cuota bills", () => {
    // Same count left, but a plan whose statements lag (or that counted a 00/N row as billed)
    // ends later: it reads after the plan that finishes first, whatever its first-cuota month.
    const endsJan = plan("ENDS JAN", 2, "2026-11", 3);
    const endsDec = plan("ENDS DEC", 2, "2026-06", 7);
    expect(sortActivePurchases([endsJan, endsDec]).map((p) => p.label)).toEqual(["ENDS DEC", "ENDS JAN"]);
  });


  it("orders by the cuotas left, fewest first", () => {
    const long = plan("LONG", 20, "2025-06");
    const short = plan("SHORT", 3, "2026-11");
    const mid = plan("MID", 5, "2026-01");
    expect(sortActivePurchases([long, short, mid]).map((p) => p.label)).toEqual(["SHORT", "MID", "LONG"]);
  });

  it("breaks a tie on the remaining count by the first-cuota month, not by name", () => {
    // Three plans with three cuotas left: the one whose first cuota bills in November reads
    // after the two that started in October, whatever its name.
    const express = plan("EXPRESS PLAZA A", 3, "2026-11");
    const arcal = plan("MUNICIPALIDAD DE ARCAL", 3, "2026-10");
    const alerce = plan("RECAUDACION EX PLAZA ALERCE", 3, "2026-10");
    expect(sortActivePurchases([express, arcal, alerce]).map((p) => p.label)).toEqual([
      "MUNICIPALIDAD DE ARCAL",
      "RECAUDACION EX PLAZA ALERCE",
      "EXPRESS PLAZA A",
    ]);
  });

  it("the remaining count still wins over an earlier first-cuota month", () => {
    const older = plan("OLDER", 4, "2026-01");
    const newer = plan("NEWER", 3, "2026-11");
    expect(compareActivePurchases(newer, older)).toBeLessThan(0);
  });

  it("rows without a first-due month sort last among the same count, by label", () => {
    const b = plan("B SIN MES", 3, "");
    const a = plan("A SIN MES", 3, "");
    const dated = plan("ZZZ", 3, "2027-06");
    const fewer = plan("FEWER", 2, "");
    expect(sortActivePurchases([b, dated, a, fewer]).map((p) => p.label)).toEqual([
      "FEWER",
      "ZZZ",
      "A SIN MES",
      "B SIN MES",
    ]);
  });

  it("falls back to a stable Spanish label order", () => {
    const n = plan("ÑANDÚ", 3, "2026-10");
    const o = plan("OSO", 3, "2026-10");
    const m = plan("mono", 3, "2026-10");
    expect(sortActivePurchases([o, n, m]).map((p) => p.label)).toEqual(["mono", "ÑANDÚ", "OSO"]);
    expect(compareActivePurchases(o, o)).toBe(0);
  });

  it("does not mutate its input", () => {
    const input = [plan("B", 3, "2026-11"), plan("A", 3, "2026-10")];
    const out = sortActivePurchases(input);
    expect(input.map((p) => p.label)).toEqual(["B", "A"]);
    expect(out.map((p) => p.label)).toEqual(["A", "B"]);
  });
});

describe("sortCuotaLinesInActiveOrder", () => {
  it("lists a facturación's cuotas in the plans' «Compras activas» order, a plan's lines by cuota", () => {
    const plans = [
      { ...plan("AAA LONG", 5, "2026-10", 6), purchase_id: "p-aaa" },
      { ...plan("ZZZ SHORT", 1, "2026-10", 2), purchase_id: "p-zzz" },
    ];
    const lines = [
      { purchase_id: "p-aaa", installment_index: 0, label: "AAA LONG" },
      { purchase_id: "p-zzz", installment_index: 1, label: "ZZZ SHORT 2" },
      { purchase_id: "p-zzz", installment_index: 0, label: "ZZZ SHORT 1" },
    ];
    expect(sortCuotaLinesInActiveOrder(lines, plans).map((l) => l.label)).toEqual([
      "ZZZ SHORT 1",
      "ZZZ SHORT 2",
      "AAA LONG",
    ]);
  });

  it("throws on a line whose plan is not among the plans", () => {
    expect(() => sortCuotaLinesInActiveOrder([{ purchase_id: "p-x", installment_index: 0 }], [])).toThrow(/p-x/);
  });
});
