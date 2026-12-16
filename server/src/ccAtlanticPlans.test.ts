import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { accountValueAt } from "./accountValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { ccFinancingCostByDateInUnit } from "./ccFinancingCostDaily.js";
import { ccInstallmentDebtDailyFrame, ccHistorialLinesAtMonthEndsFrame } from "./ccInstallmentDebtDaily.js";
import { ccInstallmentInterestForAccount } from "./ccInstallmentInterest.js";
import { installmentRemainderAfterFacturacion } from "./ccInstallmentLedgerDb.js";
import { createManualCcInstallmentPurchase, setStatementLineCuotas } from "./ccInstallmentManual.js";
import { ccOwedByCurrencyAtYmd, ccRevaluationCostByDate } from "./ccOwedWalk.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { insertLines } from "./cards/lineWrites.js";
import { planRows } from "./cards/purchases.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { db } from "./db.js";
import { roundToCurrency } from "./displayUnits.js";
import { convertValue } from "./valueConvert.js";
import { convertCurrency } from "./rates.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { cachedFlowsExpenseLinesList } from "./flowsExpenseLineLists.js";
import { gastosMonthRows } from "./flowsExpensesGastos.js";
import { lineValueIn } from "./lineMoney.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { ccBilledCuotasIdentity } from "../scripts/lib/ccBilledCuotasIdentity.js";
import { toMinorIn } from "./displayUnits.js";

/**
 * Cuota plans on a card whose billing frame is not pesos (docs/card-billing-frame-plan.md, wave 4):
 * the `atlantic` test issuer bills in dollars and sells in cuotas. Its plans are dollar contracts,
 * stored in dollars and cents (migration 396), through the real import:
 *
 * - plan A, printed by three statements (cuotas 1–3 of 4, 1,50 % — 4 × 77,26 = 309,04 on a
 *   principal of 300: 9,04 of interest, 2,26 billed per cuota);
 * - plan B, entered by hand (150 in 3), which the third statement takes over when it prints its
 *   cuota 1 of 50;
 * - plan C, an open-cycle line of 90,31 converted to 3 cuotas (30,10 + 30,10 + 30,11, the cents
 *   split down with the last cuota absorbing).
 *
 * The first two facturaciones are paid in dollars a few days after their close, the third not yet.
 */

const NOTE = "vitest-atlantic-plans";
const TODAY = chileCalendarTodayYmd();
const UNITS = ["clp", "usd", "eur"] as const;
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const ym = (iso: string) => iso.slice(0, 7);
const monthBefore = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 2, Math.min(d, lastDay))).toISOString().slice(0, 10);
};
const monthAdd = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
};
const monthEndOf = (month: string) => addDays(`${monthAdd(month, 1)}-01`, -1);

// Three closes one calendar month apart, the last on last month's last day; the open cycle is this month.
const C3 = addDays(`${ym(TODAY)}-01`, -1);
const C2 = monthBefore(C3);
const C1 = monthBefore(C2);
const OPEN_DAY = `${ym(TODAY)}-01`;
const PA = addDays(C1, -15);
const PB = addDays(C2, 5);
const P1 = addDays(C1, 10);
const P2 = addDays(C2, 10);
const M0 = ym(TODAY);

let card = 0;
let planC = 0;

function line(day: string, merchant: string, amount: number, kind: CardCanonicalLine["kind"], id: string): CardCanonicalLine {
  return {
    kind,
    transaction_date: day,
    posting_date: null,
    printed_transaction_date: ddmm(day),
    printed_posting_date: null,
    merchant,
    description: merchant,
    place: null,
    country: null,
    currency: "usd",
    amount,
    origin_amount: null,
    installment: null,
    origin_card_last4: null,
    cuota_purchase: null,
    document: { line_id: id, dedupe_key: id, section: "international_usd", raw_text: `${ddmm(day)} ${merchant}`, duplicate_across_statements: false },
  } as CardCanonicalLine;
}

/** A cuota line: the plan's principal as the line's amount, the cuota and the plan's total (the bank's «total a pagar»). */
function cuotaLine(day: string, merchant: string, principal: number, n: number, count: number, cuota: number, total: number, rate: string, id: string): CardCanonicalLine {
  return {
    ...line(day, merchant, principal, "installment_cuota", id),
    installment: { number: n, count, cuota_amount: cuota, total_amount: total, interest_rate_text: rate, cuota_type: null, plan_id: `${NOTE}|${merchant}` },
  };
}

function statement(close: string, from: string, saldoAnterior: number, paid: number, facturado: number, lines: CardCanonicalLine[]): CardCanonicalStatement {
  return {
    document: `${NOTE}-usd-${close}.pdf`,
    card_group: "ATLANTIC",
    close: ddmm(close),
    period_from: ddmm(from),
    period_to: ddmm(close),
    pay_by: ddmm(addDays(close, 25)),
    card_last4: "7704",
    card_product: "Vitest",
    currency: "usd",
    layout: "international_usd",
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      saldo_anterior: saldoAnterior,
      abono: -paid,
      // No printed totals: the statement bills its lines (cuotas included). The reconcile's dollar
      // statement reads the international layout, which knows no cuotas (wave 5 picks the rules by
      // «the card's primary statement»), so a printed total with cuotas in it would not add up.
      compras_cargos: null,
      monto_facturado: null,
      deuda_total: roundToCurrency(saldoAnterior - paid + facturado, "usd"),
      next_period_from: ddmm(addDays(close, 1)),
      next_period_to: ddmm(monthEndOf(ym(addDays(close, 1)))),
    },
    lines,
  };
}

function importStatements(statements: CardCanonicalStatement[]): void {
  const details = applyCanonicalCardStatements(statements, { dryRun: false });
  expect(details.problems).toEqual([]);
  expect(details.applied).toBe(true);
}

const A = (n: number) => cuotaLine(PA, "SOFA STORE VITEST", 300, n, 4, 77.26, 309.04, "1,50 %", `${NOTE}|A|${n}`);

beforeAll(() => {
  for (const r of db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|atlantic|${NOTE}%`) as { id: number }[]) {
    deleteTempCardMaster(r.id);
  }
  card = createTempCardMaster({ issuer: "atlantic", last4: "7704", key: NOTE });
  db.prepare(`INSERT INTO credit_card_cupos (account_id, currency, amount_minor) VALUES (?, 'usd', ?)`).run(card, toMinorIn(5000, "usd"));
  importStatements([
    statement(C1, addDays(C1, -29), 0, 0, 127.26, [A(1), line(addDays(C1, -10), "DINER VITEST", 50, "card_purchase", `${NOTE}|1|1`)]),
    statement(C2, addDays(C1, 1), 127.26, 127.26, 97.26, [
      line(P1, "PAGO", -127.26, "card_payment", `${NOTE}|2|0`),
      A(2),
      line(addDays(C2, -6), "TAXI VITEST", 20, "card_purchase", `${NOTE}|2|1`),
    ]),
  ]);
  // Plan B by hand, in the third cycle; the third statement prints its cuota 1 and takes it over.
  createManualCcInstallmentPurchase(card, { purchase_date: PB, total_amount: 150, cuotas_totales: 3, merchant: "ARMCHAIR VITEST", card_group: "ATLANTIC" });
  importStatements([
    statement(C3, addDays(C2, 1), 97.26, 97.26, 127.26, [
      line(P2, "PAGO", -97.26, "card_payment", `${NOTE}|3|0`),
      A(3),
      cuotaLine(PB, "ARMCHAIR VITEST", 150, 1, 3, 50, 150, "0,00 %", `${NOTE}|B|1`),
    ]),
  ]);
  // Plan C: an open-cycle charge converted to cuotas through the line's cuota control.
  expect(insertLines(card, { lines: [{ transaction_date: OPEN_DAY, merchant: "LAPTOP VITEST", currency: "usd", amount: 90.31, raw_line: NOTE }], errors: [] }).inserted).toBe(1);
  const laptop = db
    .prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = 'LAPTOP VITEST'`)
    .get(card) as { id: number };
  planC = setStatementLineCuotas(card, laptop.id, 3)!;
  clearAggregationCache();
});

afterAll(() => {
  deleteTempCardMaster(card);
  clearAggregationCache();
});

describe("cuota plans on a dollar card", () => {
  it("stores each plan, its cuotas and its takeover in dollars and cents", () => {
    const plans = planRows([card]).map((p) => ({ merchant: p.merchant, total: p.total_amount, currency: p.currency, n: p.cuotas_totales, source: p.source }));
    expect(plans).toEqual([
      { merchant: "SOFA STORE VITEST", total: 309.04, currency: "usd", n: 4, source: "pdf" },
      // The hand-made plan the statement took over: the statement's plan now.
      { merchant: "ARMCHAIR VITEST", total: 150, currency: "usd", n: 3, source: "pdf" },
      { merchant: "LAPTOP VITEST", total: 90.31, currency: "usd", n: 3, source: "manual" },
    ]);
    const cuotas = db
      .prepare(
        `SELECT ${minorAmountSql("p.amount_minor", "p.currency")} AS amount, p.currency, p.cuota_current FROM cc_installment_payments p JOIN cc_installment_purchases pr ON pr.id = p.purchase_id
         WHERE pr.account_id = ? ORDER BY pr.id, p.cuota_current`
      )
      .all(card);
    expect(cuotas).toEqual([
      { amount: 77.26, currency: "usd", cuota_current: 1 },
      { amount: 77.26, currency: "usd", cuota_current: 2 },
      { amount: 77.26, currency: "usd", cuota_current: 3 },
      { amount: 50, currency: "usd", cuota_current: 1 },
    ]);
    expect(planC).toBe(planRows([card])[2]!.id);
  });

  it("schedules «Cuotas por facturación» in dollars, to the cent, with the debt left after each", () => {
    const ledger = creditCardInstallmentsResponse(card);
    expect(ledger.billing_currency).toBe("usd");
    const ahead = ledger.months.filter((m) => m.month >= M0).map((m) => [m.month, m.total, m.debt_after]);
    // M0: A's cuota 4, B's cuota 2, C's cuota 1; M1: B's 3, C's 2; M2: C's 3 (the cent left over).
    expect(ahead).toEqual([
      [M0, 157.36, 110.21],
      [monthAdd(M0, 1), 80.1, 30.11],
      [monthAdd(M0, 2), 30.11, 0],
    ]);
    const breakdown = ledger.months.find((m) => m.month === monthAdd(M0, 2))!.breakdown;
    expect(breakdown.map((b) => [b.installment_index, b.amount])).toEqual([[2, 30.11]]);
  });

  it("keeps the statement frame in dollars: facturado + cupo en cuotas = balance", () => {
    const detail = billingDetailCacheForAccount(card).detail;
    const row = (close: string) => detail.find((r) => r.billing_month === ym(close))!;
    for (const close of [C1, C2, C3]) {
      const r = row(close);
      // To the cent (the billing core sums the two as floats).
      expect(r.balance_statement).toBe(roundToCurrency(r.total_facturado! + r.cupo_statement, "usd"));
    }
    expect([row(C1).total_facturado, row(C2).total_facturado, row(C3).total_facturado]).toEqual([127.26, 97.26, 127.26]);
    // After the third close the statement frame's cupo is the cuotas left to bill (A's fourth,
    // B's second and third), and the balance is what the owed walk reads that day.
    expect(row(C3).cupo_statement).toBeCloseTo(177.26, 9);
    expect(row(C3).balance_statement).toBe(304.52);
    expect(row(C3).cuota_a_pagar_next_mes).toBe(127.26);
    // The bank's «saldo capital cuotas» after that close counts principal (A's 300 less 3 × 75
    // billed, B's 150 less 50); today plan C, bought in the open cycle, is all ahead too.
    expect(installmentRemainderAfterFacturacion(card, ym(C3), C3, "usd").amount).toBe(175);
    expect(installmentRemainderAfterFacturacion(card, ym(C3), TODAY, "usd").amount).toBe(265.31);
  });

  it("books the plan's interest as a financing cost on the purchase day, in the frame and in other units", () => {
    expect(ccInstallmentInterestForAccount(card).map((p) => [p.principal, p.total, p.interest])).toEqual([[300, 309.04, 9.04]]);
    expect(ccFinancingCostByDateInUnit(card, "usd").get(PA)).toBeCloseTo(9.04, 9);
    for (const unit of ["clp", "eur"] as const) {
      const cost = ccFinancingCostByDateInUnit(card, unit).get(PA) ?? 0;
      const revaluation = ccRevaluationCostByDate(card, unit).get(PA) ?? 0;
      expect(cost - revaluation).toBeCloseTo(convertValue(9.04, "usd", unit, PA, "debt")!, 6);
    }
  });

  it("walks the plan debt in dollars, retiring each billed cuota on the dollar payment of its facturación", () => {
    const [beforeClose, afterClose, beforePay, paid, midCycle, atC3] = ccInstallmentDebtDailyFrame(card, [
      addDays(C1, -1),
      C1,
      addDays(P1, -1),
      P1,
      addDays(C2, 4),
      C3,
    ])!;
    expect(beforeClose).toBe(300);
    // Each cuota's share of the interest is debt from the close that bills it.
    expect(afterClose).toBe(302.26);
    expect(beforePay).toBe(302.26);
    // The first facturación paid (127,26, exactly its facturado): cuota 1 leaves that day.
    expect(paid).toBe(225);
    expect(midCycle).toBe(227.26);
    // B bought: +150; the third facturación unpaid keeps A's cuota 3 and B's cuota 1.
    expect(atC3).toBe(302.26);
  });

  it("draws the historial's «deuda en cuotas» from that walk", () => {
    const month = ym(C2);
    const lines = ccHistorialLinesAtMonthEndsFrame([card], "usd", [month], TODAY)!.get(month)!;
    expect(lines.plan_debt).toBe(ccInstallmentDebtDailyFrame(card, [monthEndOf(month)])![0]);
    expect(lines.plan_debt! * 100).toBeCloseTo(Math.round(lines.plan_debt! * 100), 6);
  });

  it("owes and is worth its dollars at each date's rate", () => {
    // The owed walk holds a plan's whole total (interest included) from its purchase day: 309,04
    // + 50 + 20 + 150 − 127,26 − 97,26.
    expect(ccOwedByCurrencyAtYmd(card, C3)!.owed).toEqual({ usd: 304.52 });
    expect(ccOwedByCurrencyAtYmd(card, addDays(C2, 4))!.owed).toEqual({ usd: 251.78 });
    for (const unit of UNITS) {
      const digits = unit === "clp" ? 0 : 6;
      const value = (owed: number, day: string) => (unit === "usd" ? owed : convertValue(owed, "usd", unit, day, "debt")!);
      expect(accountValueAt(card, C3, unit)!.value).toBeCloseTo(value(304.52, C3), digits);
    }
  });

  it("holds verify-cc-billed-cuotas' identity: every printed cuota is a scheduled one", () => {
    const months = ccBilledCuotasIdentity(card);
    expect(months.map((m) => [m.billing_month, m.billed, m.cuota_a_pagar, m.cancelled, m.unexplained])).toEqual([
      [ym(C1), 77.26, 77.26, 0, 0],
      [ym(C2), 77.26, 77.26, 0, 0],
      [ym(C3), 127.26, 127.26, 0, 0],
    ]);
  });

  it("builds the plans' expense lines in dollars: cuotas and «Total» rows, their pesos at the day's mid", () => {
    // The pipeline the Expenses page reads does not throw on a dollar card with plans.
    const lines = buildFlowsExpenseLines([card]);
    const mid = (usd: number, day: string) => roundToCurrency(convertCurrency(usd, "usd", "clp", day, { side: "mid" })!, "clp");
    const ofMerchant = (merchant: string, role: string) => lines.filter((l) => l.merchant === merchant && l.line_role === role);

    // Plan B's cuotas 2 and 3, from the plan's schedule (no statement prints them yet).
    const armchairCuotas = ofMerchant("ARMCHAIR VITEST", "installment_cuota").filter((l) => l.statement_line_id < 0);
    expect(armchairCuotas.length).toBeGreaterThan(0);
    for (const l of armchairCuotas) {
      expect(l.amount).toEqual({ value: 50, currency: "usd" });
      expect(l.billing_value).toEqual({ value: 50, currency: "usd" });
      expect(l.installment_total).toEqual({ value: 150, currency: "usd" });
      expect(l.values!.clp).toEqual({ value: mid(50, l.purchase_on!), rate_source: "day" });
    }

    // Plan C's three cuotas: 30,10 + 30,10 + 30,11, its total 90,31.
    const laptopCuotas = ofMerchant("LAPTOP VITEST", "installment_cuota");
    expect(laptopCuotas.map((l) => l.amount!).sort((a, b) => a.value - b.value)).toEqual([
      { value: 30.1, currency: "usd" },
      { value: 30.1, currency: "usd" },
      { value: 30.11, currency: "usd" },
    ]);
    for (const l of laptopCuotas) expect(l.installment_total).toEqual({ value: 90.31, currency: "usd" });

    // Every plan's «Total» row in dollars, at its principal (A with its interest).
    const totals = lines.filter((l) => l.line_role === "installment_purchase_total");
    expect(totals.map((l) => [l.merchant, l.amount, l.billing_value, l.installment_total]).sort()).toEqual(
      [
        ["ARMCHAIR VITEST", { value: 150, currency: "usd" }, { value: 150, currency: "usd" }, { value: 150, currency: "usd" }],
        ["LAPTOP VITEST", { value: 90.31, currency: "usd" }, { value: 90.31, currency: "usd" }, { value: 90.31, currency: "usd" }],
        ["SOFA STORE VITEST", { value: 309.04, currency: "usd" }, { value: 309.04, currency: "usd" }, { value: 309.04, currency: "usd" }],
      ].sort()
    );
    for (const l of totals) expect(l.values!.clp).toEqual({ value: mid(l.amount!.value, l.purchase_on!), rate_source: "day" });
  });

  it("adds a facturación's lines up to its row in dollars, the cuotas it bills included", () => {
    const facturaciones = billingDetailCacheForAccount(card).facturaciones;
    for (const close of [C1, C2, C3]) {
      const row = facturaciones.find((r) => r.billing_month === ym(close))!;
      const res = cachedFlowsExpenseLinesList("usd", { kind: "facturacion", account_id: card, billing_month: row.billing_month });
      const t = res.facturacion_totals!;
      expect(t.gastos.currency).toBe("usd");
      expect(res.lines.some((l) => l.installment_total != null)).toBe(true);
      expect(roundToCurrency(t.gastos.value + t.financing_cost.value, "usd")).toBe(row.facturado_total);
    }
  });

  it("counts a billed cuota in the month's gastos in pesos at its day's mid", () => {
    const lines = buildFlowsExpenseLines([card]);
    const month = ym(C3);
    // «Por cuota»: the month billed A's cuota 3 and B's cuota 1, each at its pesos.
    const billed = lines.filter((l) => l.line_role === "installment_cuota" && l.billing_month === month);
    expect(billed.map((l) => l.amount!.value).sort()).toEqual([50, 77.26]);
    // The card's own lines (the pipeline lists every source's).
    const cardLines = lines.filter((l) => l.source === "cc" && l.account_id === card);
    const row = gastosMonthRows(cardLines, "split", "clp").find((r) => r.period_month === month)!;
    const cuotasPesos = billed.reduce((a, l) => a + lineValueIn(l, "clp")!, 0);
    // Nothing else counts in that month: the gastos are exactly the cuotas' pesos.
    expect(cuotasPesos).toBeGreaterThan(0);
    expect(row.gastos_mes).toBe(cuotasPesos);
  });

  it("shows each cuota once in «Por cuota» — the printed line, or the scheduled one while none is printed — and each plan once in «Total»", () => {
    const lines = buildFlowsExpenseLines([card]);
    const cuotas = (merchant: string) =>
      lines
        .filter((l) => l.merchant === merchant && l.line_role === "installment_cuota")
        .map((l) => [l.nro_cuota_current, l.statement_line_id > 0 ? "printed" : "scheduled", l.amount!.value] as const)
        .sort((a, b) => a[0]! - b[0]!);
    // A: cuotas 1–3 printed by the three statements (no synthetic twin), cuota 4 scheduled.
    expect(cuotas("SOFA STORE VITEST")).toEqual([
      [1, "printed", 77.26],
      [2, "printed", 77.26],
      [3, "printed", 77.26],
      [4, "scheduled", 77.26],
    ]);
    // B: cuota 1 printed by the third statement, 2 and 3 scheduled.
    expect(cuotas("ARMCHAIR VITEST")).toEqual([
      [1, "printed", 50],
      [2, "scheduled", 50],
      [3, "scheduled", 50],
    ]);
    expect(cuotas("LAPTOP VITEST")).toEqual([
      [1, "scheduled", 30.1],
      [2, "scheduled", 30.1],
      [3, "scheduled", 30.11],
    ]);

    const cardLines = lines.filter((l) => l.source === "cc" && l.account_id === card);
    const split = gastosMonthRows(cardLines, "split", "usd");
    const gastos = (month: string) => split.find((r) => r.period_month === month)?.gastos_mes;
    // A printed month (A's cuota 3 + B's cuota 1) and the open month, printed nothing yet (A's
    // cuota 4 + B's cuota 2 + C's cuota 1): the cuotas' dollars, to the cent.
    expect(gastos(ym(C3))).toBe(127.26);
    expect(gastos(M0)).toBe(157.36);

    // «Total»: each plan once, at its total (A 309,04, B 150, C 90,31), beside the two one-shots
    // (50 + 20), and nothing else; the split mode adds up to the same dollars.
    const total = gastosMonthRows(cardLines, "total", "usd");
    const sum = (rows: typeof total) => roundToCurrency(rows.reduce((a, r) => a + r.gastos_mes, 0), "usd");
    expect(sum(total)).toBe(619.35);
    expect(lines.filter((l) => l.line_role === "installment_purchase_total").map((l) => l.merchant).sort()).toEqual([
      "ARMCHAIR VITEST",
      "LAPTOP VITEST",
      "SOFA STORE VITEST",
    ]);
  });
});
