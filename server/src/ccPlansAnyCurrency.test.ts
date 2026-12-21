import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { EMPTY_CARD_STATEMENT_HEADER, cardStatementLineSchema, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { accountValueAt } from "./accountValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import {
  facturacionStreamRateWithSourceResolver,
  facturacionRowPlanCuotasByStream,
  nonFramePlanStreams,
  planCuotasByStream,
  ccCupoFrame,
} from "./ccBillingViews.js";
import { ccFinancingCostByDateInUnit } from "./ccFinancingCostDaily.js";
import { buildCcGlanceForAccount } from "./ccGlance.js";
import { ccInstallmentDebtDailyFrame, ccInstallmentPlanTailFrameForAccounts } from "./ccInstallmentDebtDaily.js";
import { ccInstallmentsDbApiPayload, ccInstallmentStreamSchedules, planScheduleMonthsForStream } from "./ccInstallmentLedgerDb.js";
import { createManualCcInstallmentPurchase, setStatementLineCuotas } from "./ccInstallmentManual.js";
import { ccOwedByCurrency, ccOwedTotalIn, owedStreamIn } from "./ccOwedByCurrency.js";
import { ccOwedByCurrencyAtYmd, ccRevaluationCostByDate } from "./ccOwedWalk.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { buildSantanderStatement } from "./santanderStatementImport.js";
import { insertLines } from "./cards/lineWrites.js";
import { planRows } from "./cards/purchases.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { db } from "./db.js";
import { roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { memberLedgerInUnit, mergeMembersInUnit } from "./creditCardGroupLedger.js";
import { framedFacturacionBars } from "./ccDailyHistorialBlock.js";
import type { CcFacturacionServedRow } from "./ccBillingViews.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { cachedFlowsExpenseLinesList } from "./flowsExpenseLineLists.js";
import { convertCurrency } from "./rates.js";
import { convertValue } from "./valueConvert.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { ccBilledCuotasIdentity } from "./ccBilledCuotasIdentity.js";
import { toMinorIn } from "./displayUnits.js";

/**
 * Cuota plans in any card currency (docs/history/card-statement-streams-plan.md §C, S3b): a statement in any
 * currency the card bills in carries cuota plans in ITS currency, with that stream's own cuota a
 * pagar, deuda en cuotas, schedule and cupo en cuotas; the card's frame figures add every other
 * stream converted into the frame (statement frame: the stored mid on the facturación's pay-by − 1).
 *
 * (A) A peso card (BCI: pesos and a dollar side) with dollar plans on its dollar statements over three
 * closes — one with interest — beside a peso plan on its peso statements, every statement through
 * the real import. (B) A dollar card with a euro side (`atlantic`) with a euro plan on its euro
 * statements. (C) The writers. (D) The Santander international statement JSON prints no cuotas.
 *
 * Every date is fixed (the clock is pinned, `vi.setSystemTime`), and the fixture's window carries its
 * own rates (`pinRates`: US$1 = $905,50 through 2026-07-15 and $912 from 2026-07-16, €1 = US$1,10,
 * restored afterwards), so the frame figures below are amounts × those rates worked out by hand. The
 * step sets apart what a facturación row shows (today's mid, $905,50) from the statement frame of
 * the third facturación and of the open one (their pay-by − 1, after the step: $912).
 */

const NOTE = "vitest-s3b-plans";
// Inside the open cycle (July), before the third facturación's pay-by (2026-07-25)…
const TODAY = "2026-07-10";
// …and after it, still inside the open cycle.
const AFTER_PAY_BY = "2026-07-28";
const CLP_PER_USD = 905.5;
const CLP_PER_USD_FROM_STEP = 912;
const RATE_STEP = "2026-07-16";
const USD_PER_EUR = 1.1;
const RATES_FROM = "2026-03-01";
const RATES_TO = "2026-08-31";
const UNITS = ["clp", "usd", "eur"] as const;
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
const monthEndOf = (month: string) => addDaysIso(`${monthAdd(month, 1)}-01`, -1);

// Three closes one calendar month apart, the last on June's last day; the open cycle is July.
const C3 = "2026-06-30";
const C2 = monthBefore(C3);
const C1 = monthBefore(C2);
const P1 = addDaysIso(C1, 10);
const P2 = addDaysIso(C2, 10);
const M0 = ym(TODAY);

function line(o: { currency: string; card: string; day: string; merchant: string; amount: number; kind: CardCanonicalLine["kind"]; id: string }): CardCanonicalLine {
  return {
    kind: o.kind,
    transaction_date: o.day,
    posting_date: null,
    printed_transaction_date: ddmm(o.day),
    printed_posting_date: null,
    merchant: o.merchant,
    description: o.merchant,
    place: null,
    country: null,
    currency: o.currency,
    amount: o.amount,
    origin_amount: null,
    installment: null,
    origin_card_last4: null,
    cuota_purchase: null,
    document: { line_id: o.id, dedupe_key: o.id, section: "international_usd", raw_text: `${ddmm(o.day)} ${o.merchant}`, duplicate_across_statements: false },
  } as CardCanonicalLine;
}

/** A cuota line: the plan's principal as its amount, the cuota and the plan's total (the bank's «total a pagar»). */
function cuota(o: {
  currency: string;
  card: string;
  day: string;
  merchant: string;
  principal: number;
  n: number;
  count: number;
  cuota: number;
  total: number;
  rate: string;
}): CardCanonicalLine {
  const id = `${NOTE}|${o.card}|${o.merchant}|${o.n}`;
  return {
    ...line({ currency: o.currency, card: o.card, day: o.day, merchant: o.merchant, amount: o.principal, kind: "installment_cuota", id }),
    installment: {
      number: o.n,
      count: o.count,
      cuota_amount: o.cuota,
      total_amount: o.total,
      interest_rate_text: o.rate,
      cuota_type: null,
      plan_id: `${NOTE}|${o.card}|${o.merchant}`,
    },
  };
}

/** A statement with no printed total (it bills its lines, cuotas included), each stream's own document. */
function statement(o: {
  card: string;
  group: string;
  last4: string;
  currency: string;
  close: string;
  from: string;
  saldoAnterior: number;
  paid: number;
  facturado: number;
  lines: CardCanonicalLine[];
}): CardCanonicalStatement {
  return {
    document: `${NOTE}-${o.card}-${o.currency}-${o.close}.pdf`,
    card_group: o.group,
    close: ddmm(o.close),
    period_from: ddmm(o.from),
    period_to: ddmm(o.close),
    pay_by: ddmm(addDaysIso(o.close, 25)),
    card_last4: o.last4,
    card_product: "Vitest",
    currency: o.currency,
    layout: "international_usd",
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      saldo_anterior: o.saldoAnterior,
      abono: -o.paid,
      compras_cargos: null,
      monto_facturado: null,
      deuda_total: roundToCurrency(o.saldoAnterior - o.paid + o.facturado, o.currency),
      next_period_from: ddmm(addDaysIso(o.close, 1)),
      next_period_to: ddmm(monthEndOf(ym(addDaysIso(o.close, 1)))),
    },
    lines: o.lines,
  };
}

function importStatements(statements: CardCanonicalStatement[]): void {
  const details = applyCanonicalCardStatements(statements, { dryRun: false });
  expect(details.problems).toEqual([]);
  expect(details.applied).toBe(true);
}

const setClock = (ymd: string) => {
  vi.setSystemTime(new Date(`${ymd}T15:00:00Z`));
  clearAggregationCache();
};

/** Every stored rate the fixture's window reads set to the fixture's own (the rows found restored at the end). */
function pinRates(): () => void {
  const days: string[] = [];
  for (let d = RATES_FROM; d <= RATES_TO; d = addDaysIso(d, 1)) days.push(d);
  const fx = db.prepare(`SELECT date, clp_per_usd FROM fx_daily WHERE date BETWEEN ? AND ?`).all(RATES_FROM, RATES_TO) as { date: string; clp_per_usd: number }[];
  const eur = db
    .prepare(`SELECT date, mid, source FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date BETWEEN ? AND ?`)
    .all(RATES_FROM, RATES_TO) as { date: string; mid: number; source: string }[];
  const upsertFx = db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET clp_per_usd = excluded.clp_per_usd`);
  const upsertEur = db.prepare(
    `INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, ?, ?) ON CONFLICT(base, quote, date) DO UPDATE SET mid = excluded.mid, source = excluded.source`
  );
  for (const d of days) {
    upsertFx.run(d, d < RATE_STEP ? CLP_PER_USD : CLP_PER_USD_FROM_STEP);
    upsertEur.run(d, USD_PER_EUR, "vitest");
  }
  return () => {
    db.prepare(`DELETE FROM fx_daily WHERE date BETWEEN ? AND ?`).run(RATES_FROM, RATES_TO);
    db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date BETWEEN ? AND ?`).run(RATES_FROM, RATES_TO);
    for (const r of fx) upsertFx.run(r.date, r.clp_per_usd);
    for (const r of eur) upsertEur.run(r.date, r.mid, r.source);
  };
}

function removeFixture(): void {
  for (const r of db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|%|${NOTE}%`) as { id: number }[]) {
    deleteTempCardMaster(r.id);
  }
  clearAggregationCache();
}

let peso = 0;
let atlantic = 0;
let restoreRates: (() => void) | null = null;

// (A) The peso card. Dollar plan D (interest: 4 × 77,53 = 310,12 on a principal of 301,13 — 8,99 of
// interest, 2,25 + 2,25 + 2,24 + 2,25 billed cuota by cuota) and dollar plan E (150,05 in 3: 50,02 +
// 50,02 + 50,01); peso plan P (400.000 in 4). Each facturación is paid in its own currency on the
// next statement: pesos by PAGO, dollars by ABONO DE DIVISAS; the third is still unpaid.
const PD = addDaysIso(C1, -15);
const PE = addDaysIso(C1, 15);
const PP = addDaysIso(C1, -12);
const D = (n: number) =>
  cuota({ currency: "usd", card: "bci", day: PD, merchant: "TV STORE VITEST", principal: 301.13, n, count: 4, cuota: 77.53, total: 310.12, rate: "1,50 %" });
const E = (n: number) =>
  cuota({ currency: "usd", card: "bci", day: PE, merchant: "CAMERA VITEST", principal: 150.05, n, count: 3, cuota: 50.02, total: 150.05, rate: "0,00 %" });
const P = (n: number) =>
  cuota({ currency: "clp", card: "bci", day: PP, merchant: "SOFA PESO VITEST", principal: 400_000, n, count: 4, cuota: 100_000, total: 400_000, rate: "0,00 %" });
const bciLine = (currency: string, day: string, merchant: string, amount: number, kind: CardCanonicalLine["kind"], id: string) =>
  line({ currency, card: "bci", day, merchant, amount, kind, id: `${NOTE}|bci|${id}` });
const bciStatement = (currency: string, close: string, from: string, saldo: number, paid: number, facturado: number, lines: CardCanonicalLine[]) =>
  statement({ card: "bci", group: "BCI", last4: "7731", currency, close, from, saldoAnterior: saldo, paid, facturado, lines });

// (B) The atlantic card: euro plan F (240,36 in 3 × 80,12) bought in the second cycle.
const PF = addDaysIso(C1, 12);
const F = (n: number) =>
  cuota({ currency: "eur", card: "atlantic", day: PF, merchant: "BIKE EURO VITEST", principal: 240.36, n, count: 3, cuota: 80.12, total: 240.36, rate: "0,00 %" });
const atlLine = (currency: string, day: string, merchant: string, amount: number, kind: CardCanonicalLine["kind"], id: string) =>
  line({ currency, card: "atlantic", day, merchant, amount, kind, id: `${NOTE}|atlantic|${id}` });
const atlStatement = (currency: string, close: string, from: string, saldo: number, paid: number, facturado: number, lines: CardCanonicalLine[]) =>
  statement({ card: "atlantic", group: "ATLANTIC", last4: "7732", currency, close, from, saldoAnterior: saldo, paid, facturado, lines });

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setClock(TODAY);
  restoreRates = pinRates();
  removeFixture();
  peso = createTempCardMaster({ issuer: "bci", last4: "7731", key: `${NOTE}-bci` });
  db.prepare(`INSERT INTO credit_card_cupos (account_id, currency, amount_minor) VALUES (?, 'clp', ?), (?, 'usd', ?)`).run(peso, toMinorIn(3_000_000, "clp"), peso, toMinorIn(2000, "usd"));
  importStatements([
    bciStatement("clp", C1, addDaysIso(C1, -29), 0, 0, 125_000, [P(1), bciLine("clp", addDaysIso(C1, -5), "SUPER VITEST", 25_000, "card_purchase", "clp|1|1")]),
    bciStatement("usd", C1, addDaysIso(C1, -29), 0, 0, 127.27, [D(1), bciLine("usd", addDaysIso(C1, -8), "DINER USD VITEST", 49.74, "card_purchase", "usd|1|1")]),
    bciStatement("clp", C2, addDaysIso(C1, 1), 125_000, 125_000, 100_000, [bciLine("clp", P1, "PAGO", -125_000, "card_payment", "clp|2|0"), P(2)]),
    bciStatement("usd", C2, addDaysIso(C1, 1), 127.27, 127.27, 127.55, [
      bciLine("usd", P1, "ABONO DE DIVISAS", -127.27, "card_payment", "usd|2|0"),
      D(2),
      E(1),
    ]),
    bciStatement("clp", C3, addDaysIso(C2, 1), 100_000, 100_000, 100_000, [bciLine("clp", P2, "PAGO", -100_000, "card_payment", "clp|3|0"), P(3)]),
    bciStatement("usd", C3, addDaysIso(C2, 1), 127.55, 127.55, 127.55, [
      bciLine("usd", P2, "ABONO DE DIVISAS", -127.55, "card_payment", "usd|3|0"),
      D(3),
      E(2),
    ]),
  ]);

  atlantic = createTempCardMaster({ issuer: "atlantic", last4: "7732", key: `${NOTE}-atlantic` });
  importStatements([
    atlStatement("usd", C1, addDaysIso(C1, -29), 0, 0, 50, [atlLine("usd", addDaysIso(C1, -10), "DINER VITEST", 50, "card_purchase", "usd|1|1")]),
    atlStatement("eur", C1, addDaysIso(C1, -29), 0, 0, 33.33, [atlLine("eur", addDaysIso(C1, -9), "HOTEL VITEST", 33.33, "card_purchase", "eur|1|1")]),
    atlStatement("usd", C2, addDaysIso(C1, 1), 50, 50, 20.4, [
      atlLine("usd", P1, "PAGO", -50, "card_payment", "usd|2|0"),
      atlLine("usd", addDaysIso(C2, -6), "TAXI VITEST", 20.4, "card_purchase", "usd|2|1"),
    ]),
    atlStatement("eur", C2, addDaysIso(C1, 1), 33.33, 33.33, 80.12, [atlLine("eur", P1, "PAGO", -33.33, "card_payment", "eur|2|0"), F(1)]),
    atlStatement("usd", C3, addDaysIso(C2, 1), 20.4, 20.4, 15.15, [
      atlLine("usd", P2, "PAGO", -20.4, "card_payment", "usd|3|0"),
      atlLine("usd", addDaysIso(C3, -4), "BOOKS VITEST", 15.15, "card_purchase", "usd|3|1"),
    ]),
    atlStatement("eur", C3, addDaysIso(C2, 1), 80.12, 80.12, 80.12, [atlLine("eur", P2, "PAGO", -80.12, "card_payment", "eur|3|0"), F(2)]),
  ]);
  clearAggregationCache();
});

afterAll(() => {
  removeFixture();
  restoreRates?.();
  vi.useRealTimers();
  clearAggregationCache();
});

describe("(A) a peso card with dollar cuota plans on its dollar statements", () => {
  it("stores each plan in its statement's currency", () => {
    expect(planRows([peso]).map((p) => [p.merchant, p.total_amount, p.currency, p.cuotas_totales])).toEqual([
      ["SOFA PESO VITEST", 400_000, "clp", 4],
      ["TV STORE VITEST", 310.12, "usd", 4],
      ["CAMERA VITEST", 150.05, "usd", 3],
    ]);
    expect(nonFramePlanStreams(peso).map((s) => s.currency)).toEqual(["usd"]);
  });

  it("bills each facturación's cuotas per stream: the peso row's cuota a pagar is the pesos plus the dollars at the row's rate", () => {
    const rows = billingDetailCacheForAccount(peso).facturaciones;
    const row = (close: string) => rows.find((r) => r.billing_month === ym(close))!;
    // At $905,50: US$77,53 = $70.203 (70.203,415); US$127,55 = $115.497 (115.496,525). The third
    // facturación is unpaid with its pay-by ahead: today's mid, not its statement frame ($912).
    const expected = new Map([
      [C1, { usd: 77.53, total: 170_203 }],
      [C2, { usd: 127.55, total: 215_497 }],
      [C3, { usd: 127.55, total: 215_497 }],
    ]);
    for (const [close, { usd, total }] of expected) {
      // Per stream, natively.
      expect(facturacionRowPlanCuotasByStream(peso, row(close))).toEqual(new Map([["clp", 100_000], ["usd", usd]]));
      expect(row(close).cuota_a_pagar).toBe(total);
      // The dollar cuotas at the rate the row shows its dollars at, as inside its dollar billing amount.
      const usdSide = row(close).facturado_other_streams.find((f) => f.currency === "usd")!;
      expect(usdSide.rate).toBe(CLP_PER_USD);
      expect(row(close).cuota_a_pagar! - 100_000).toBe(Math.round(usd * usdSide.rate!));
    }
    // The dollar statement's facturado (its lines, its cuotas included) is the dollar side.
    expect(row(C3).facturado_other_streams.find((f) => f.currency === "usd")!.amount).toBe(127.55);
    expect(row(C3).facturado).toBe(100_000);
  });

  it("states deuda en cuotas per stream: each stream's cuotas left after the close", () => {
    const month = ym(C3);
    const frame = ccCupoFrame(peso, planScheduleMonthsForStream(peso, "clp"));
    // Dollars: D's cuota 4 (77,53, its interest share in it) and E's cuota 3 (50,01).
    const byStream = frame.cupoAfterCloseByStream(month);
    expect(byStream.get("clp")).toEqual({ native: 100_000, frame: 100_000 });
    // The statement frame (pay-by − 1, 2026-07-24): US$127,54 × 912 = $116.316 (116.316,48).
    expect(byStream.get("usd")).toEqual({ native: 127.54, frame: 116_316 });
    const row = billingDetailCacheForAccount(peso).facturaciones.find((r) => r.billing_month === month)!;
    expect(row.deuda_en_cuotas).toBe(216_316);
  });

  it("keeps the statement frame: facturado + cupo en cuotas = balance, the dollar part at pay-by − 1", () => {
    const detail = billingDetailCacheForAccount(peso).detail;
    const row = (close: string) => detail.find((r) => r.billing_month === ym(close))!;
    for (const close of [C1, C2, C3]) expect(row(close).balance_statement).toBe(row(close).total_facturado! + row(close).cupo_statement);
    // US$127,55 × 912 = $116.326 (116.325,6); US$127,54 × 912 = $116.316.
    expect(row(C3).total_facturado).toBe(216_326);
    expect(row(C3).cupo_statement).toBe(216_316);
    expect(row(C3).cuota_a_pagar_next_mes).toBe(216_326);
  });

  it("schedules «Cuotas por facturación» per stream and in the frame", () => {
    const streams = ccInstallmentStreamSchedules(peso);
    const usdMonths = streams.get("usd")!.months.map((m) => [m.month, m.total, m.debt_after]);
    expect(usdMonths).toEqual([
      [ym(C1), 77.53, 382.64],
      [ym(C2), 127.55, 255.09],
      [ym(C3), 127.55, 127.54],
      // D's cuota 4 (its interest share included in the printed 77,53) and E's cuota 3.
      [M0, 127.54, 0],
    ]);
    const ledger = creditCardInstallmentsResponse(peso);
    expect(ledger.billing_currency).toBe("clp");
    const open = ledger.months.find((m) => m.month === M0)!;
    // The open month's statement frame (its pay-by − 1, after the step): US$127,54 × 912 = $116.316.
    expect(open.total).toBe(216_316);
    expect(open.debt_after).toBe(0);
    // Every month's breakdown adds up to its total exactly, the dollar cuotas apportioned to the converted month.
    for (const m of ccInstallmentsDbApiPayload(peso).months) {
      expect(roundToCurrency(m.breakdown.reduce((s, b) => s + b.amount, 0), "clp")).toBe(m.total);
    }
    expect(ccInstallmentsDbApiPayload(peso).months.find((m) => m.month === M0)!.breakdown.map((b) => b.amount).sort((a, b) => a - b)).toEqual([
      // E's cuota 3 (US$50,01 → 45.609,12) and D's cuota 4 (US$77,53 → 70.707,36): $116.316 between them.
      45_609, 70_707, 100_000,
    ]);
  });

  it("rolls a facturación's cuotas off the schedule once its pay-by passes", () => {
    try {
      expect(creditCardInstallmentsResponse(peso).months.map((m) => m.month)).toContain(ym(C3));
      setClock(AFTER_PAY_BY);
      expect(creditCardInstallmentsResponse(peso).months.map((m) => m.month)).not.toContain(ym(C3));
      expect(creditCardInstallmentsResponse(peso).months.map((m) => m.month)).toContain(M0);
    } finally {
      setClock(TODAY);
    }
  });

  it("draws the money bars in one money: each plan's total in the frame", () => {
    const bars = new Map(ccInstallmentsDbApiPayload(peso).purchases.map((p) => [p.label, p.money_bar!.share_of_largest]));
    // P's $400.000 fills the bar; at the current facturación's rate ($912) D's US$310,12 is $282.829,
    // E's US$150,05 $136.846.
    expect(bars.get("SOFA PESO VITEST")).toBe(1);
    expect(bars.get("TV STORE VITEST")).toBeCloseTo(282_829 / 400_000, 12);
    expect(bars.get("CAMERA VITEST")).toBeCloseTo(136_846 / 400_000, 12);
  });

  it("ends the projected plan tail at exactly zero in the frame", () => {
    const tail = ccInstallmentPlanTailFrameForAccounts([peso], "clp", TODAY)!;
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.at(-1)!.plan_debt).toBe(0);
  });

  it("walks the plan debt per currency: the dollar sub-balance at each date's rate", () => {
    // Pesos: P's 400.000 less cuotas 1 and 2 (paid by PAGO on P1 and P2). Dollars: D's principal
    // and E's, D's interest billed at the three closes, less cuota 1 (ABONO DE DIVISAS on P1) and the
    // second facturación's 127,55 (on P2): 301,13 + 150,05 + 6,74 − 77,53 − 127,55 = 252,84.
    const [atC3] = ccInstallmentDebtDailyFrame(peso, [C3])!;
    expect(atC3).toBe(roundToCurrency(200_000 + convertCurrency(252.84, "usd", "clp", C3, { side: "debt" })!, "clp"));
    // Before any plan: no plan debt; with D alone (bought before P): its dollars at that day's rate.
    const [beforeD, dAlone] = ccInstallmentDebtDailyFrame(peso, [addDaysIso(PD, -1), addDaysIso(PD, 1)])!;
    expect(beforeD).toBeNull();
    expect(dAlone).toBe(roundToCurrency(convertCurrency(301.13, "usd", "clp", addDaysIso(PD, 1), { side: "debt" })!, "clp"));
  });

  it("owes the dollar plans in its dollar sub-balance and is worth both at each date's rate", () => {
    // The month-end anchors, per stream in the statement frame: each stream's facturado and the
    // cuotas it has left (dollars: 127,55 + 127,54).
    expect(ccOwedByCurrencyAtYmd(peso, C3)!.owed).toEqual({ clp: 200_000, usd: 255.09 });
    const anchors = db.prepare(`SELECT currency, amount FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = ? ORDER BY currency`).all(peso, C3);
    expect(anchors).toEqual([
      { currency: "clp", amount: 200_000 },
      { currency: "usd", amount: 255.09 },
    ]);
    for (const unit of UNITS) {
      const expected =
        (unit === "clp" ? 200_000 : convertValue(200_000, "clp", unit, C3, "debt")!) +
        (unit === "usd" ? 255.09 : convertValue(255.09, "usd", unit, C3, "debt")!);
      expect(accountValueAt(peso, C3, unit)!.value).toBeCloseTo(expected, unit === "clp" ? 0 : 2);
    }
  });

  it("books the dollar plan's interest on its purchase day: in the frame and in every unit at that day's rate", () => {
    for (const unit of UNITS) {
      const cost = ccFinancingCostByDateInUnit(peso, unit).get(PD) ?? 0;
      const revaluation = ccRevaluationCostByDate(peso, unit).get(PD) ?? 0;
      const expected = unit === "usd" ? 8.99 : convertValue(8.99, "usd", unit, PD, "debt")!;
      expect(cost - revaluation).toBeCloseTo(unit === "clp" ? roundToCurrency(expected, "clp") : expected, 6);
    }
  });

  it("states each currency's cupo en cuotas in the bank cupo identity", () => {
    const owed = ccOwedByCurrency(peso, TODAY);
    expect(owed.last_closed_billing_month).toBe(ym(C3));
    expect(owed.frame_currency).toBe("clp");
    expect(owed.streams[0]).toMatchObject({ currency: "clp", facturado: 100_000, installment_remainder: 100_000, total: 200_000 });
    expect(owedStreamIn(owed, "usd")).toEqual({ currency: "usd", facturado: 127.55, open_cycle_lines: 0, total: 252.84, installment_remainder: 125.29, remaining_cuotas: 2 });
    expect(ccOwedTotalIn(owed, "usd")).toBe(252.84);
  });

  it("draws the dollar plans' cuotas on the dollar side of the glance", () => {
    const g = buildCcGlanceForAccount(peso)!;
    const side = (c: string) => g.sides.find((s) => s.currency === c)!;
    expect(side("clp").segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["previous", ym(C3), 100_000],
      ["cuotas", M0, 100_000],
    ]);
    expect(side("usd").segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["previous", ym(C3), 127.55],
      ["cuotas", M0, 125.29],
    ]);
    expect(side("usd").used).toBe(252.84);
  });

  it("holds the billed-cuotas identity per statement: each prints its stream's cuota a pagar", () => {
    expect(ccBilledCuotasIdentity(peso).map((m) => [m.currency ?? "frame", m.billing_month, m.billed, m.cuota_a_pagar, m.unexplained])).toEqual([
      ["frame", ym(C1), 100_000, 100_000, 0],
      ["frame", ym(C2), 100_000, 100_000, 0],
      ["frame", ym(C3), 100_000, 100_000, 0],
      ["usd", ym(C1), 77.53, 77.53, 0],
      ["usd", ym(C2), 127.55, 127.55, 0],
      ["usd", ym(C3), 127.55, 127.55, 0],
    ]);
  });

  it("builds the dollar plans' expense lines in dollars, their billing value in pesos at the facturación's rate", () => {
    const lines = buildFlowsExpenseLines([peso]);
    const rate = facturacionStreamRateWithSourceResolver(peso, "usd", billingDetailCacheForAccount(peso).facturaciones);
    const scheduled = lines.filter((l) => l.statement_line_id < 0 && l.line_role === "installment_cuota" && l.amount?.currency === "usd");
    expect(scheduled.map((l) => [l.merchant, l.billing_month, l.amount!.value]).sort()).toEqual([
      ["CAMERA VITEST", M0, 50.01],
      ["TV STORE VITEST", M0, 77.53],
    ]);
    for (const l of scheduled) {
      const r = rate(l.billing_month);
      expect(l.billing_value).toEqual({ value: roundToCurrency(l.amount!.value * r.frame_per_unit, "clp"), currency: "clp" });
      expect(l.installment_total!.currency).toBe("clp");
    }
    // Each facturación's modal adds up to its row exactly, and its dollar cuota lines to the dollar
    // part of the row's cuota a pagar (apportioned to it): the third facturación's US$77,53 and
    // US$50,02 at $905,50 are 70.203,415 and 45.293,11, each rounding down, while the row's
    // US$127,55 is $115.497.
    const rows = billingDetailCacheForAccount(peso).facturaciones;
    for (const month of [ym(C3), M0]) {
      const row = rows.find((r) => r.billing_month === month)!;
      const list = cachedFlowsExpenseLinesList("clp", { kind: "facturacion", account_id: peso, billing_month: month });
      if (month === ym(C3)) {
        const t = list.facturacion_totals!;
        expect(t.gastos.value + t.financing_cost.value).toBe(row.facturado_total);
      }
      const usdCuotas = lines.filter((l) => l.billing_month === month && l.line_role === "installment_cuota" && l.amount_usd != null && l.amount_usd !== 0);
      expect(usdCuotas.length).toBeGreaterThan(0);
      expect(usdCuotas.reduce((s, l) => s + l.billing_value!.value, 0)).toBe(row.cuota_a_pagar! - 100_000);
    }
  });
});

describe("(B) a dollar card with a euro plan on its euro statements", () => {
  it("stores the plan in euros and bills its cuotas into the dollar frame at pay-by − 1", () => {
    expect(planRows([atlantic]).map((p) => [p.total_amount, p.currency, p.cuotas_totales])).toEqual([[240.36, "eur", 3]]);
    const rows = billingDetailCacheForAccount(atlantic).facturaciones;
    const row = rows.find((r) => r.billing_month === ym(C3))!;
    expect(planCuotasByStream(atlantic, ym(C3), 0)).toEqual(new Map([["usd", 0], ["eur", 80.12]]));
    // €80,12 × 1,10 = US$88,13 (88,132).
    expect(row.cuota_a_pagar).toBe(88.13);
    expect(row.deuda_en_cuotas).toBe(88.13);
    const detail = billingDetailCacheForAccount(atlantic).detail.find((r) => r.billing_month === ym(C3))!;
    expect(detail.balance_statement).toBe(roundToCurrency(detail.total_facturado! + detail.cupo_statement, "usd"));
    expect(detail.cupo_statement).toBe(88.13);
    // US$15,15 of dollar lines and the euro statement's €80,12 (US$88,13).
    expect(detail.total_facturado).toBe(103.28);
  });

  it("owes the plan in its euro sub-balance, its remainder in the euro cupo, its walk at each date's rate", () => {
    expect(ccOwedByCurrencyAtYmd(atlantic, C3)!.owed).toEqual({ usd: 15.15, eur: 160.24 });
    const owed = ccOwedByCurrency(atlantic, TODAY);
    expect(owed.streams[0]).toMatchObject({ currency: "usd", installment_remainder: 0, total: 15.15 });
    expect(owedStreamIn(owed, "eur")).toEqual({ currency: "eur", facturado: 80.12, open_cycle_lines: 0, total: 160.24, installment_remainder: 80.12, remaining_cuotas: 1 });
    // F's 240,36 less cuota 1 (paid by the euro PAGO on P2).
    const [atC3] = ccInstallmentDebtDailyFrame(atlantic, [C3])!;
    // Euros have no spread: €160,24 × 1,10 = US$176,26 (176,264).
    expect(atC3).toBe(176.26);
    expect(ccInstallmentPlanTailFrameForAccounts([atlantic], "usd", TODAY)!.at(-1)!.plan_debt).toBe(0);
    for (const unit of UNITS) {
      const expected =
        (unit === "usd" ? 15.15 : convertValue(15.15, "usd", unit, C3, "debt")!) +
        (unit === "eur" ? 160.24 : convertValue(160.24, "eur", unit, C3, "debt")!);
      expect(accountValueAt(atlantic, C3, unit)!.value).toBeCloseTo(expected, unit === "clp" ? 0 : 2);
    }
  });

  it("holds the billed-cuotas identity per statement and draws the plan on the euro side", () => {
    expect(ccBilledCuotasIdentity(atlantic).filter((m) => m.currency === "eur").map((m) => [m.billing_month, m.billed, m.cuota_a_pagar, m.unexplained])).toEqual([
      [ym(C1), 0, 0, 0],
      [ym(C2), 80.12, 80.12, 0],
      [ym(C3), 80.12, 80.12, 0],
    ]);
    const g = buildCcGlanceForAccount(atlantic)!;
    expect(g.sides.find((s) => s.currency === "eur")!.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["previous", ym(C3), 80.12],
      ["cuotas", M0, 80.12],
    ]);
  });

  it("builds the euro plan's scheduled cuota in euros, its billing value in dollars at the facturación's rate", () => {
    const lines = buildFlowsExpenseLines([atlantic]);
    const scheduled = lines.filter((l) => l.statement_line_id < 0 && l.line_role === "installment_cuota" && l.merchant === "BIKE EURO VITEST");
    expect(scheduled.map((l) => [l.billing_month, l.amount])).toEqual([[M0, { value: 80.12, currency: "eur" }]]);
    const r = facturacionStreamRateWithSourceResolver(atlantic, "eur", billingDetailCacheForAccount(atlantic).facturaciones)(M0);
    expect(scheduled[0]!.billing_value).toEqual({ value: roundToCurrency(80.12 * r.frame_per_unit, "usd"), currency: "usd" });
  });
});

describe("(E) the served shape: every stream of a facturación is one object (S3a)", () => {
  const servedRow = (card: number, close: string) => creditCardInstallmentsResponse(card).facturaciones!.find((r) => r.billing_month === ym(close))!;
  const barOf = (card: number, close: string) => creditCardInstallmentsResponse(card).historial_chart!.find((p) => p.month === ym(close))!;

  it("serves the peso card's row per stream: the dollar stream with its own cuotas and deuda en cuotas", () => {
    const row = servedRow(peso, C3);
    expect(row.streams).toEqual([
      { currency: "clp", facturado: 100_000, cuota_a_pagar: 100_000, deuda_en_cuotas: 100_000, billing_amount: 100_000, rate: null, rate_source: null },
      // US$127,55 at today's mid ($905,50): $115.497.
      { currency: "usd", facturado: 127.55, cuota_a_pagar: 127.55, deuda_en_cuotas: 127.54, billing_amount: 115_497, rate: CLP_PER_USD, rate_source: "live" },
    ]);
    // Σ billing amounts = the total; Σ each stream's cuotas in the frame (at its rate) = cuota a pagar.
    expect(row.streams.reduce((s, st) => s + st.billing_amount!, 0)).toBe(row.facturado_total);
    expect(100_000 + Math.round(127.55 * CLP_PER_USD)).toBe(row.cuota_a_pagar);
  });

  it("stacks the bar from each stream's own cuotas: the peso rest never goes below zero for the dollar cuotas", () => {
    const bar = barOf(peso, C3);
    expect(bar).toMatchObject({
      facturado_cuotas: 215_497,
      // The peso stream's facturado less its own cuotas (it billed nothing else).
      facturado_rest: 0,
      // The dollar stream less its cuotas: nothing else billed in dollars.
      other_streams_total: 0,
      other_streams: [{ currency: "usd", amount: 0 }],
      facturado_total: 215_497,
    });
    expect(bar.facturado_cuotas! + bar.facturado_rest! + bar.other_streams_total!).toBe(servedRow(peso, C3).facturado_total);
  });

  it("serves the dollar card's euro stream with its cuotas, and its bar adds up to the row", () => {
    const row = servedRow(atlantic, C3);
    expect(row.streams.map((st) => [st.currency, st.facturado, st.cuota_a_pagar, st.deuda_en_cuotas, st.billing_amount])).toEqual([
      ["usd", 15.15, null, 0, 15.15],
      ["eur", 80.12, 80.12, 80.12, 88.13],
    ]);
    expect(row.facturado_total).toBe(103.28);
    expect(barOf(atlantic, C3)).toMatchObject({ facturado_cuotas: 88.13, facturado_rest: 15.15, other_streams_total: 0, facturado_total: 103.28 });
  });

  it("serves «Cuotas por facturación» per stream, each in its currency, and every plan row in its plan's currency", () => {
    const ledger = creditCardInstallmentsResponse(peso);
    expect(ledger.by_currency.map((st) => st.currency)).toEqual(["clp", "usd"]);
    const usd = ledger.by_currency.find((st) => st.currency === "usd")!;
    expect(usd.months.map((m) => [m.month, m.total, m.debt_after])).toEqual([
      [ym(C3), 127.55, 127.54],
      [M0, 127.54, 0],
    ]);
    // The frame months are every stream's in the frame, month by month.
    expect(ledger.months.map((m) => m.month)).toEqual(ledger.by_currency[0]!.months.map((m) => m.month));
    expect(Object.fromEntries(ledger.purchases.map((p) => [p.label, p.currency]))).toEqual({
      "SOFA PESO VITEST": "clp",
      "TV STORE VITEST": "usd",
      "CAMERA VITEST": "usd",
    });
    expect(creditCardInstallmentsResponse(atlantic).by_currency.map((st) => st.currency)).toEqual(["eur"]);
  });
});

describe("(F) the group ledger in a display unit: a bar adds up to its row", () => {
  const GROUP_UNITS = ["usd", "eur"] as const;
  const billedRows = (rows: readonly CcFacturacionServedRow[] | undefined) => (rows ?? []).filter((r) => r.facturado_total != null);

  it("builds each member's bar from its row's per-stream figures: bar total = row total, every month, exactly", () => {
    for (const unit of GROUP_UNITS) {
      for (const card of [peso, atlantic]) {
        const member = memberLedgerInUnit(creditCardInstallmentsResponse(card), unit, TODAY);
        const rows = billedRows(member.facturaciones);
        expect(rows.length).toBeGreaterThanOrEqual(4);
        for (const row of rows) {
          const point = member.historial_chart!.find((p) => p.month === row.billing_month)!;
          expect(point.facturado_total, `${card} ${unit} ${row.billing_month}`).toBe(row.facturado_total);
        }
      }
    }
    // In dollars the peso card's dollar stream keeps its own dollars: C3's US$127,55 of cuotas beside
    // the peso cuotas at C3's mid; nothing else billed, so the rest and the other streams are zero.
    const usd = memberLedgerInUnit(creditCardInstallmentsResponse(peso), "usd", TODAY);
    const c3 = usd.historial_chart!.find((p) => p.month === ym(C3))!;
    const pesoCuotas = roundToCurrency(convertCurrency(100_000, "clp", "usd", C3, { side: "mid" })!, "usd");
    expect(c3).toMatchObject({
      facturado_cuotas: sumInCurrency([pesoCuotas, 127.55], "usd"),
      facturado_rest: 0,
      other_streams_total: 0,
      other_streams: [{ currency: "usd", amount: 0 }],
    });
  });

  it("merges the members' bars: the group's bar = the merged row's total on every month both cards bill", () => {
    for (const unit of GROUP_UNITS) {
      const merged = mergeMembersInUnit([creditCardInstallmentsResponse(peso), creditCardInstallmentsResponse(atlantic)], unit, TODAY);
      const rows = billedRows(merged.facturaciones);
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const row of rows) {
        const point = merged.historial_chart!.find((p) => p.month === row.billing_month)!;
        expect(sumInCurrency([point.facturado_total!], unit), `${unit} ${row.billing_month}`).toBe(row.facturado_total);
      }
    }
  });

  it("stacks the same bars in the day-period block", () => {
    for (const unit of GROUP_UNITS) {
      const member = memberLedgerInUnit(creditCardInstallmentsResponse(peso), unit, TODAY);
      const bars = framedFacturacionBars([{ accountId: peso, points: [], closeIsoForMonth: (m) => `${m}-15` }], "clp", unit);
      for (const row of billedRows(member.facturaciones)) {
        const bar = bars.find((b) => b.as_of_date === `${row.billing_month}-15`)!;
        expect(sumInCurrency([bar.facturado_total!], unit), `${unit} ${row.billing_month}`).toBe(row.facturado_total);
      }
    }
  });
});

describe("(C) the writers", () => {
  it("refuses a plan in a currency the card's issuer does not bill in", () => {
    expect(() =>
      createManualCcInstallmentPurchase(peso, { purchase_date: TODAY, total_amount: 100, currency: "eur", cuotas_totales: 2, merchant: "EURO VITEST" })
    ).toThrow(/EUR is not a currency the card's issuer \(bci\) bills in/);
  });

  it("refuses a plan whose cuota lines are in two currencies, writing nothing", () => {
    const card = createTempCardMaster({ issuer: "bci", last4: "7733", key: `${NOTE}-chain` });
    const twin = (currency: string) =>
      cuota({ currency, card: "chain", day: PP, merchant: "TWIN CURRENCY VITEST", principal: 150, n: 1, count: 3, cuota: 50, total: 150, rate: "0,00 %" });
    const st = (currency: string) =>
      statement({ card: "chain", group: "BCI", last4: "7733", currency, close: C1, from: addDaysIso(C1, -29), saldoAnterior: 0, paid: 0, facturado: 50, lines: [twin(currency)] });
    expect(() => applyCanonicalCardStatements([st("clp"), st("usd")], { dryRun: false })).toThrow(
      /its cuota lines are in clp, usd — one plan is one currency/
    );
    expect(planRows([card])).toEqual([]);
  });

  it("refuses two plans in different currencies that would share one expense key, naming both", () => {
    const card = createTempCardMaster({ issuer: "bci", last4: "7734", key: `${NOTE}-key` });
    // 15.000 pesos and 150,00 dollars: one total in minor units, one day, merchant and count.
    // Each statement row its own parser id, as a parsed document gives it.
    const plan = (currency: string, principal: number, cuotaAmount: number): CardCanonicalLine => {
      const l = cuota({ currency, card: "key", day: PP, merchant: "SAME KEY VITEST", principal, n: 1, count: 3, cuota: cuotaAmount, total: principal, rate: "0,00 %" });
      return { ...l, installment: { ...l.installment!, plan_id: `${NOTE}|key|${currency}` }, document: { ...l.document, line_id: `${l.document.line_id}|${currency}`, dedupe_key: `${l.document.dedupe_key}|${currency}` } };
    };
    const st = (currency: string, l: CardCanonicalLine, facturado: number) =>
      statement({ card: "key", group: "BCI", last4: "7734", currency, close: C1, from: addDaysIso(C1, -29), saldoAnterior: 0, paid: 0, facturado, lines: [l] });
    expect(() =>
      applyCanonicalCardStatements([st("clp", plan("clp", 15_000, 5_000), 5_000), st("usd", plan("usd", 150, 50), 50)], { dryRun: false })
    ).toThrow(/cuota plans \d+ \(CLP\) and \d+ \(USD\) produce one expense key installment-h:/);
    // Two chains a document names as one plan (one parser plan id) in two currencies: refused too.
    const samePlanId = (l: CardCanonicalLine): CardCanonicalLine => ({ ...l, installment: { ...l.installment!, plan_id: `${NOTE}|key|one` } });
    expect(() =>
      applyCanonicalCardStatements([st("clp", samePlanId(plan("clp", 15_000, 5_000)), 5_000), st("usd", samePlanId(plan("usd", 150, 50)), 50)], {
        dryRun: false,
      })
    ).toThrow(/is in CLP, its statement chain in USD — one plan is one currency/);
    expect(planRows([card])).toEqual([]);
  });

  it("converts a dollar line of a peso card to a dollar plan", () => {
    expect(
      insertLines(peso, { lines: [{ transaction_date: TODAY, merchant: "HEADPHONES USD VITEST", currency: "usd", amount: 99.99, raw_line: NOTE }], errors: [] })
        .inserted
    ).toBe(1);
    const lineId = (
      db
        .prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = 'HEADPHONES USD VITEST'`)
        .get(peso) as { id: number }
    ).id;
    const plan = setStatementLineCuotas(peso, lineId, 3)!;
    try {
      expect(db.prepare(`SELECT ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales FROM cc_installment_purchases WHERE id = ?`).get(plan)).toEqual({
        total_amount: 99.99,
        currency: "usd",
        cuotas_totales: 3,
      });
      clearAggregationCache();
      // Its cuotas are the dollar stream's: 33,33 each, the open month's first.
      expect(ccInstallmentStreamSchedules(peso).get("usd")!.months.find((m) => m.month === M0)!.total).toBe(roundToCurrency(127.54 + 33.33, "usd"));
    } finally {
      setStatementLineCuotas(peso, lineId, null);
      clearAggregationCache();
    }
  });
});

describe("(D) the Santander international statement JSON", () => {
  it("refuses a cuota line: the bank prints none on that statement", () => {
    // A row the contract accepts: an installment line billing its cuota.
    const cuotaRow = cardStatementLineSchema.parse({
      kind: "installment",
      transaction_date: C3,
      posting_date: null,
      merchant: "CUOTA VITEST",
      amount: 10,
      origin_amount: null,
      country: null,
      place: null,
      card_last4: null,
      authorization_code: null,
      installment: { number: 1, count: 3, cuota_amount: 10, total_amount: 30 },
      raw_text: "CUOTA VITEST",
    });
    expect(() =>
      buildSantanderStatement("usd", [cuotaRow], { billed_total: 10, payments_total: 0 }, {
        accountId: peso,
        mainCurrency: "clp",
        statementDate: ddmm(C3),
        cardGroup: "santander",
        periodFrom: ddmm(addDaysIso(C2, 1)),
        payBy: ddmm(addDaysIso(C3, 25)),
        cardLast4: "7731",
        nextClose: null,
      } as Parameters<typeof buildSantanderStatement>[3])
    ).toThrow(/international statement JSON prints no cuotas/);
  });
});
