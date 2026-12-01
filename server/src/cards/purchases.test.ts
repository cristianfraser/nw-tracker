import { describe, expect, it } from "vitest";
import {
  dedupeInstallmentPurchaseLedgerRows,
  merchantsMatchForCrossDedupe,
  oneShotLinesSupersededAmong,
  planMatchesOneShotLine,
  purchaseFirstDueYm,
  type CardPlanForMatching,
} from "./purchases.js";

const plan = (over: Partial<CardPlanForMatching> = {}): CardPlanForMatching => ({
  source: "pdf",
  id: 1,
  purchase_date: "2026-06-30",
  total_amount: 300_000,
  currency: "clp",
  cuotas_totales: 3,
  merchant: "TIENDA EJEMPLO",
  twin_index: 0,
  cuota_split: { split: "floor_last_absorbs", evidenced: true },
  printed_cuotas: [],
  ...over,
});

describe("purchases: a line that has a plan", () => {
  it("is the plan's purchase at its principal or one cuota, same merchant and day", () => {
    expect(planMatchesOneShotLine(plan(), "TIENDA EJEMPLO", "2026-06-30", 300_000, "clp")).toBe(true);
    expect(planMatchesOneShotLine(plan(), "TIENDA EJEMPLO", "2026-06-30", 100_000, "clp")).toBe(true);
    expect(planMatchesOneShotLine(plan(), "TIENDA EJEMPLO", "2026-07-01", 300_000, "clp")).toBe(false);
    expect(planMatchesOneShotLine(plan(), "OTRA TIENDA", "2026-06-30", 300_000, "clp")).toBe(false);
    expect(planMatchesOneShotLine(plan(), "TIENDA EJEMPLO", "2026-06-30", 250_000, "clp")).toBe(false);
  });

  it("matches merchants across the statement and the web table (BCI suffixes)", () => {
    expect(merchantsMatchForCrossDedupe("ENTEL HOGAR (T)", "ENTEL HOGAR,SANTIAGO")).toBe(true);
    expect(merchantsMatchForCrossDedupe("ENTEL HOGAR", "OTRO")).toBe(false);
  });

  it("keeps one plan per identity: a contract-summary row gives way", () => {
    const rows = dedupeInstallmentPurchaseLedgerRows([
      plan({ id: 5, merchant: "03 CUOTAS COMERC" }),
      plan({ id: 2, merchant: "03 CUOTAS COMERC" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual([5]);
  });
});

describe("purchases: a plan's first cuota month", () => {
  const pr = { id: 9, purchase_date: "2026-03-15", merchant: "TIENDA", source: "pdf", first_due_month: null };
  const pay = (over: Partial<Parameters<typeof purchaseFirstDueYm>[1][number]>) => ({
    pay_by_date: "2026-05-10",
    statement_date: null,
    statement_period_month: null,
    period_to_join: null,
    amount: 10_000, currency: "clp",
    cuota_current: null,
    ...over,
  });

  it("is the month of the printed cuota 1", () => {
    expect(purchaseFirstDueYm(pr, [pay({ cuota_current: 1, statement_period_month: "2026-04" })])).toBe("2026-04");
  });

  it("is the statement after the last 00/N preamble", () => {
    expect(purchaseFirstDueYm(pr, [pay({ cuota_current: 0, statement_period_month: "2026-03" })])).toBe("2026-04");
  });

  it("falls to the purchase month, and throws naming the plan when it cannot read one", () => {
    expect(purchaseFirstDueYm(pr, [])).toBe("2026-03");
    expect(() => purchaseFirstDueYm({ ...pr, purchase_date: "??" }, [])).toThrow(/Plan 9 \(TIENDA\)/);
  });
});

/**
 * A one-shot line that re-lists a plan's cuota is superseded by the plan only when the matcher sees
 * the cuota: a miss is silent (the line stays a purchase while the plan counts it too), so a cuota
 * the statements printed for the plan is the plan's whatever the split says, and an issuer's
 * unverified split is not the only way in.
 */
describe("a re-listed cuota is superseded by its plan", () => {
  const line = (amount: number) => [{ statement_line_id: 7, merchant: "TIENDA EJEMPLO", purchase_date_iso: "2026-06-30", amount_clp: amount, currency: "clp" }];
  const supersedes = (p: CardPlanForMatching, amount: number) => oneShotLinesSupersededAmong(line(amount), [p]).has(7);

  it("an interest plan's re-listed cuota, through the cuotas printed for it", () => {
    // Principal 90.000 in 3, cuotas of 31.500 with interest: no split of 90.000 gives them.
    const interest = plan({ total_amount: 90_000, printed_cuotas: [] });
    expect(supersedes(interest, 31_500)).toBe(false);
    expect(supersedes({ ...interest, printed_cuotas: [31_500] }, 31_500)).toBe(true);
  });

  it("a plan whose stored total is a coin off its printed principal (half up)", () => {
    // Printed principal 60.003 in 6, half up: 10.001 ×5 and a last of 9.998. The stored total
    // 60.002 splits into 10.000 ×5 and 10.002 by either rule: neither printed cuota.
    const offByOne = plan({
      total_amount: 60_002,
      cuotas_totales: 6,
      cuota_split: { split: "round_half_up_last_absorbs", evidenced: true },
      printed_cuotas: [],
    });
    expect(supersedes(offByOne, 10_001)).toBe(false);
    expect(supersedes({ ...offByOne, printed_cuotas: [9_998, 10_001] }, 10_001)).toBe(true);
    expect(supersedes({ ...offByOne, printed_cuotas: [9_998, 10_001] }, 9_998)).toBe(true);
  });

  it("a plan no statement printed yet, of an issuer whose split is not evidenced: either split", () => {
    // 100.005 in 6: the bank's half-up cuota 16.668 is no floor cuota (16.667, last 16.670).
    const unprinted = plan({ total_amount: 100_005, cuotas_totales: 6, printed_cuotas: [] });
    expect(supersedes(unprinted, 16_668)).toBe(false);
    expect(supersedes({ ...unprinted, cuota_split: { split: "floor_last_absorbs", evidenced: false } }, 16_668)).toBe(true);
    // An amount no split gives stays a purchase of its own.
    expect(supersedes({ ...unprinted, cuota_split: { split: "floor_last_absorbs", evidenced: false } }, 16_669)).toBe(false);
  });
});
