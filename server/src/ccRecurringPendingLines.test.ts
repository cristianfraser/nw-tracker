import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { importCcListingLines } from "./accountImports.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { listingLineFromCardListingLine } from "./cardListingLines.js";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { ufProjector } from "./ufProjection.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { convertStatementLineToInstallmentPurchase } from "./ccInstallmentManual.js";

const restoreTables = snapshotTables([
  "cc_statements",
  "cc_statement_lines",
  "cc_expense_line_categories",
  "cc_billing_month_metrics",
  "valuations",
  "cc_owed_anchors",
  "import_batches",
  "cc_installment_purchases",
]);

const NAME = "vitest-recurring-pending";
let master = 0;
const today = chileCalendarTodayYmd();
const posted = chileCalendarAddDays(today, -2);
const pending = chileCalendarAddDays(today, -5);
// Each test charges its own amount, 20 pesos apart (inside the entry's 0,5 % tolerance): amounts a day's
// UF step apart collide on the days that step rounds to the offset, and the planner then pairs a row
// with another test's line.

beforeAll(() => {
  const id = resolveMasterAccountIdForImportCardLast4("4321");
  if (id == null) throw new Error("synthetic preset master ·4321 missing from the test DB");
  master = id;
  const r = db
    .prepare(
      `INSERT INTO recurring_payments (name, manual, frequency, due_month, due_day, amount, currency, match_days_before, match_days_after, amount_tolerance_pct)
       VALUES (?, 0, 'monthly', NULL, 6, 0.5, 'uf', 14, 7, 0.5)`
    )
    .run(NAME);
  for (const p of ["VITEST CONVENIO", "VITEST SEGURO"]) {
    db.prepare(`INSERT INTO recurring_payment_patterns (recurring_payment_id, pattern) VALUES (?, ?)`).run(Number(r.lastInsertRowid), p);
  }
});

afterAll(() => {
  db.prepare(`DELETE FROM recurring_payments WHERE name = ?`).run(NAME);
  restoreTables();
  clearAggregationCache();
});

function row(date: string, merchant: string, amount: number) {
  return listingLineFromCardListingLine({
    date,
    merchant,
    currency: "clp",
    amount,
    raw_text: `${date} ${merchant} ${amount}`,
    holder: "titular",
  });
}

function feedRows(rows: ReturnType<typeof row>[]) {
  return importCcListingLines(master, { lines: rows, errors: [] }, "cc_santander_fetch");
}

function feed(date: string, merchant: string, amount: number) {
  return feedRows([row(date, merchant, amount)]);
}

function linesNamed(merchant: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = ?`
      )
      .get(master, merchant) as { n: number }
  ).n;
}

function lineIdsNamed(merchant: string, amount: number): number[] {
  return (
    db
      .prepare(
        `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = ? ORDER BY l.id`
      )
      .all(master, merchant, amount) as { id: number }[]
  ).map((r) => r.id);
}

describe("replaceRecurringPendingLines", () => {
  it("the posted row restates the pending listing of the same pesos in place; another amount stays", () => {
    const pesos = Math.round(0.5 * ufProjector().ufOn(posted));
    feed(pending, "VITEST CONVENIO", pesos);
    feed(pending, "VITEST CONVENIO", pesos + 3_000);
    expect(linesNamed("VITEST CONVENIO")).toBe(2);
    const [pendingLine] = lineIdsNamed("VITEST CONVENIO", pesos);
    const r = feed(posted, "VITEST SEGURO", pesos);
    expect(r.recurring_pending?.replaced).toEqual([{ entry: NAME, pending_line_id: pendingLine, posted_line_id: pendingLine, outcome: "restated" }]);
    expect(r.inserted).toBe(0);
    expect(linesNamed("VITEST CONVENIO")).toBe(1);
    // One line, the pending one under the posted wording: its id (and flow, arrival) kept.
    expect(lineIdsNamed("VITEST SEGURO", pesos)).toEqual([pendingLine]);
    // The next listing of the posted row is the same line again.
    expect(feed(posted, "VITEST SEGURO", pesos).inserted).toBe(0);
    expect(linesNamed("VITEST SEGURO")).toBe(1);
  });

  it("both rows listed together are one purchase: the pending line restated as the posted row, the pending row skipped", () => {
    const posted3 = chileCalendarAddDays(today, -3);
    const pending3 = chileCalendarAddDays(today, -7);
    const pesos = Math.round(0.5 * ufProjector().ufOn(posted3)) + 20;
    feed(pending3, "VITEST CONVENIO", pesos);
    const [pendingLine] = lineIdsNamed("VITEST CONVENIO", pesos);
    const r = feedRows([row(pending3, "VITEST CONVENIO", pesos), row(posted3, "VITEST SEGURO", pesos)]);
    expect(r.recurring_pending?.replaced).toEqual([expect.objectContaining({ pending_line_id: pendingLine, outcome: "restated" })]);
    expect(r.listing_plan?.skipped).toEqual([expect.objectContaining({ reason: "recurring_pending" })]);
    expect(lineIdsNamed("VITEST CONVENIO", pesos)).toEqual([]);
    expect(lineIdsNamed("VITEST SEGURO", pesos)).toEqual([pendingLine]);
  });

  it("both on file as lines of their own: the pending line folds into the posted one", () => {
    const posted4 = chileCalendarAddDays(today, -1);
    const pending4 = chileCalendarAddDays(today, -4);
    const pesos = Math.round(0.5 * ufProjector().ufOn(posted4)) + 40;
    // A paste wrote both before either was settled (the planner's rule did not run between them).
    importCcListingLines(master, { lines: [row(pending4, "VITEST CONVENIO", pesos)], errors: [] }, "cc_web_paste");
    db.prepare(`DELETE FROM recurring_payment_patterns WHERE pattern = 'VITEST SEGURO'`).run();
    importCcListingLines(master, { lines: [row(posted4, "VITEST SEGURO", pesos)], errors: [] }, "cc_web_paste");
    const entry = (db.prepare(`SELECT id FROM recurring_payments WHERE name = ?`).get(NAME) as { id: number }).id;
    db.prepare(`INSERT INTO recurring_payment_patterns (recurring_payment_id, pattern) VALUES (?, 'VITEST SEGURO')`).run(entry);
    const [pendingLine] = lineIdsNamed("VITEST CONVENIO", pesos);
    const [postedLine] = lineIdsNamed("VITEST SEGURO", pesos);
    const r = feedRows([row(pending4, "VITEST CONVENIO", pesos), row(posted4, "VITEST SEGURO", pesos)]);
    expect(r.recurring_pending?.replaced).toEqual([{ entry: NAME, pending_line_id: pendingLine, posted_line_id: postedLine, outcome: "folded" }]);
    expect(r.listing_plan?.folds).toEqual([{ from_line_id: pendingLine, into_line_id: postedLine, reason: "recurring_pending", entry: NAME }]);
    expect(lineIdsNamed("VITEST CONVENIO", pesos)).toEqual([]);
    expect(lineIdsNamed("VITEST SEGURO", pesos)).toEqual([postedLine]);
  });

  it("both on file in a currency the listing proves complete: the pending line folds, the applied plan holds", () => {
    const posted5 = chileCalendarAddDays(today, -2);
    const pending5 = chileCalendarAddDays(today, -6);
    const pesos = Math.round(0.5 * ufProjector().ufOn(posted5)) + 60;
    importCcListingLines(master, { lines: [row(pending5, "VITEST CONVENIO", pesos)], errors: [] }, "cc_web_paste");
    db.prepare(`DELETE FROM recurring_payment_patterns WHERE pattern = 'VITEST SEGURO'`).run();
    importCcListingLines(master, { lines: [row(posted5, "VITEST SEGURO", pesos)], errors: [] }, "cc_web_paste");
    const entry = (db.prepare(`SELECT id FROM recurring_payments WHERE name = ?`).get(NAME) as { id: number }).id;
    db.prepare(`INSERT INTO recurring_payment_patterns (recurring_payment_id, pattern) VALUES (?, 'VITEST SEGURO')`).run(entry);
    const [pendingLine] = lineIdsNamed("VITEST CONVENIO", pesos);
    const [postedLine] = lineIdsNamed("VITEST SEGURO", pesos);
    const r = importCcListingLines(
      master,
      { lines: [row(pending5, "VITEST CONVENIO", pesos), row(posted5, "VITEST SEGURO", pesos)], errors: [] },
      "cc_santander_fetch",
      { listing: { windowStartIso: chileCalendarAddDays(pending5, -1), provedCurrencies: new Set(["clp"]) } }
    );
    expect(r.listing_plan?.folds).toEqual([{ from_line_id: pendingLine, into_line_id: postedLine, reason: "recurring_pending", entry: NAME }]);
    expect(lineIdsNamed("VITEST CONVENIO", pesos)).toEqual([]);
    expect(lineIdsNamed("VITEST SEGURO", pesos)).toEqual([postedLine]);
  });

  it("a pending listing converted to cuotas is its plan's purchase: the posted line does not replace it", () => {
    const posted2 = chileCalendarAddDays(today, -1);
    const pending2 = chileCalendarAddDays(today, -6);
    const pesos = Math.round(0.5 * ufProjector().ufOn(posted2));
    feed(pending2, "VITEST CONVENIO", pesos);
    const line = (
      db
        .prepare(
          `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
           WHERE s.account_id = ? AND l.merchant = 'VITEST CONVENIO' AND ${minorAmountSql("l.amount_minor", "l.currency")} = ?`
        )
        .get(master, pesos) as { id: number }
    ).id;
    convertStatementLineToInstallmentPurchase(master, line, 3);

    const r = feed(posted2, "VITEST SEGURO", pesos);
    expect(r.recurring_pending?.replaced ?? []).toEqual([]);
    expect(db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(line)).toBeDefined();
  });
});
