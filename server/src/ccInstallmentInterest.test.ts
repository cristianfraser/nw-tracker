import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { ccInstallmentInterestBillingEvents, ccInstallmentInterestForAccount, printedInstallmentRatePct } from "./ccInstallmentInterest.js";
import { backfillMissingInstallmentPaymentsForPlans } from "./ccInstallmentPaymentBackfill.js";
import { listSchedulePurchaseEvents } from "./ccInstallmentLedgerDb.js";
import { ccFinancingCostClpByDate } from "./ccFinancingCostDaily.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";

const TAG = "vitest-inst-interest";
let accountId = 0;
const planIds: Record<string, number> = {};

function insertPlan(key: string, date: string, total: number, count: number): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO cc_installment_purchases
           (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
         VALUES (?, 'A', ?, ?, ?, 'clp', ?, ?, 'pdf')`
      )
      .run(accountId, `${TAG}|${key}`, date, toMinorIn(total, "clp"), count, `${TAG} ${key}`).lastInsertRowid
  );
  planIds[key] = id;
  return id;
}

function insertCuotaLine(planId: number, key: string, statementDate: string, n: number, principal: number, cuota: number, rate: string): void {
  const st = Number(
    db
      .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, currency) VALUES (?, 'A', ?, ?, 'clp')`)
      .run(accountId, `${TAG}|${key}|${n}.pdf`, statementDate).lastInsertRowid
  );
  const rowId = `${TAG}|${key}|${n}`;
  db.prepare(
    `INSERT INTO cc_statement_lines
       (statement_id, transaction_date, merchant, amount_minor, cuota_amount_minor, nro_cuota_current,
        nro_cuota_total, interest_rate_text, parser_row_id)
     VALUES (?, '08/11/2036', ?, ?, ?, ?, 3, ?, ?)`
  ).run(st, `${TAG} ${key}`, principal, cuota, n, rate, rowId);
  db.prepare(
    `INSERT INTO cc_installment_payments
       (purchase_id, pay_by_date, amount_minor, currency, cuota_current, cuota_total, parser_row_id, statement_date, statement_period_month)
     VALUES (?, ?, ?, 'clp', ?, 3, ?, ?, ?)`
  ).run(planId, `2037-0${n}-10`, toMinorIn(cuota, "clp"), n, rowId, statementDate, `${statementDate.slice(6, 10)}-${statementDate.slice(3, 5)}`);
}

function cleanup(): void {
  db.prepare(`DELETE FROM cc_installment_payments WHERE parser_row_id LIKE ?`).run(`${TAG}|%`);
  db.prepare(`DELETE FROM cc_installment_purchases WHERE canonical_row_id LIKE ?`).run(`${TAG}|%`);
  db.prepare(`DELETE FROM cc_statements WHERE source_pdf LIKE ?`).run(`${TAG}|%`);
}

describe("installment interest", () => {
  beforeAll(() => {
    accountId = getVitestSantanderCcMasterAccountId() ?? 0;
    if (!accountId) return;
    cleanup();
    // 3,09 %: principal 2xx.xxx, cuotas 1xx.xxx + 1xx.xxx + 1xx.xxx = 3xx.xxx → interest 2x.xxx.
    const rated = insertPlan("rated", "2036-11-08", 414_418, 3);
    insertCuotaLine(rated, "rated", "22/12/2036", 1, 385_861, 104_300, "3,09 %");
    insertCuotaLine(rated, "rated", "24/01/2037", 2, 385_861, 104_300, "3,09 %");
    // 0 %: the cuotas round 7 pesos above the principal — not interest.
    const free = insertPlan("free", "2036-11-09", 108_954, 3);
    insertCuotaLine(free, "free", "22/12/2036", 1, 124_067, 36_318, "0,00% (T)");
    // No statement yet (hand-entered or from the feed): no interest known.
    insertPlan("unprinted", "2036-11-10", 500_000, 3);
    // Cuota 1's statement is not on file: the gap fill infers its row, with no close.
    const gap = insertPlan("gap", "2036-11-11", 330_000, 3);
    insertCuotaLine(gap, "gap", "24/01/2037", 2, 300_000, 110_000, "3,09 %");
    backfillMissingInstallmentPaymentsForPlans([gap]);
  });

  afterAll(cleanup);

  it("reads the printed rate", () => {
    expect(printedInstallmentRatePct("3,09 %")).toBe(3.09);
    expect(printedInstallmentRatePct("0,00% (T)")).toBe(0);
    expect(printedInstallmentRatePct("0,00")).toBe(0);
    expect(() => printedInstallmentRatePct("n/a")).toThrow(/unreadable/);
  });

  it("is total − printed principal, only for a plan printed with a positive rate", () => {
    if (!accountId) return;
    const mine = ccInstallmentInterestForAccount(accountId).filter((p) => Object.values(planIds).includes(p.purchase_id) && p.purchase_id !== planIds.gap);
    expect(mine).toEqual([
      {
        purchase_id: planIds.rated,
        iso: "2036-11-08",
        principal: 385_861,
        total: 414_418,
        interest: 28_557,
        rate_text: "3,09 %",
      },
    ]);
  });

  it("enters the cuota line as principal at purchase and each billed cuota's share of the interest at its close", () => {
    if (!accountId) return;
    const mine = (e: { iso: string }) => e.iso.startsWith("2036") || e.iso.startsWith("2037");
    const purchases = listSchedulePurchaseEvents(accountId, "clp").filter(mine);
    expect(purchases).toContainEqual({ iso: "2036-11-08", amount: 385_861 });
    expect(purchases).not.toContainEqual({ iso: "2036-11-08", amount: 414_418 });
    // 2x.xxx over 3 cuotas: 9.519 + 9.519 + 9.519; cuotas 1 and 2 at their printed closes.
    const interest = ccInstallmentInterestBillingEvents(accountId, "clp", new Set([planIds.rated!])).filter(mine);
    expect(interest.slice(0, 2)).toEqual([
      { iso: "2036-12-22", amount: 9_519 },
      { iso: "2037-01-24", amount: 9_519 },
    ]);
    expect(interest.reduce((t, e) => t + e.amount, 0)).toBe(28_557);
  });

  it("bills the interest of a cuota whose statement is not on file at its month's close, not at an error", () => {
    if (!accountId) return;
    const events = ccInstallmentInterestBillingEvents(accountId, "clp", new Set([planIds.gap!]));
    expect(events.map((e) => [e.iso.slice(0, 7), e.amount])).toEqual([["2036-12", 10_000], ["2037-01", 10_000], ["2037-02", 10_000]]);
  });

  it("is the card's financing cost on the purchase date", () => {
    if (!accountId) return;
    expect(ccFinancingCostClpByDate(accountId).get("2036-11-08")).toBe(28_557);
    expect(ccFinancingCostClpByDate(accountId).get("2036-11-09")).toBeUndefined();
  });
});
