/** A card with statements and no plan has month ends and a value; one with nothing on file reads unknown, never zero. Invented card. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountTodayValue } from "../accountTodayValue.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { upsertCreditCardValuationsFromLedger } from "../ccCreditCardValuations.js";
import { ccOwedByCurrencyAtYmd } from "../ccOwedWalk.js";
import { buildDashboardAccountRow } from "../dashboardAccounts.js";
import { db } from "../db.js";
import { historyGapsConditionKey } from "../historyGapCondition.js";
import { settleHistoryGaps } from "../historyGapsSettle.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { cardHasBillingLedger } from "./billingLedger.js";
import { cardDebtGapSpans } from "./cardDebtGaps.js";
import { cardOwedUnknownWhy } from "./cardDebtKnown.js";
import { planCount } from "./purchases.js";

const LAST4 = "7743";
const TODAY = "2026-03-03";
let id: number | null = null;

function statement(month: string, before: string, facturado: number) {
  const key = `vitest-no-plan|${month}`;
  const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;
  return parsedStatements([
    {
      card_group: "A", source_pdf: `${month}-22 estado de cuenta tarjeta ${LAST4}.pdf`, statement_date: dmy(month), period_from: dmy(before),
      period_to: dmy(month), card_last4: LAST4, card_product: "MASTER", parser_layout: "wide_master_simple", transaction_date: `10/${month.slice(5)}/${month.slice(0, 4)}`,
      merchant: "VITEST NO PLAN", dedupe_key: key, canonical_row_id: key, currency: "clp", amount_clp: String(facturado), installment_flag: "false",
      statement_monto_facturado: String(facturado), statement_deuda_total: String(facturado),
    },
  ])[0]!;
}

function importOne(): number {
  db.transaction(() => importCardStatements([statement("2026-01", "2025-12", 50000), statement("2026-02", "2026-01", 70000)]))();
  id = resolveMasterAccountIdForImportCardLast4(LAST4)!;
  clearAggregationCache();
  return id;
}

const anchors = (card: number) => db.prepare(`SELECT as_of_date, amount FROM cc_owed_anchors WHERE account_id = ? AND amount <> 0 ORDER BY as_of_date`).all(card);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T15:00:00Z`) });
  clearAggregationCache();
});
afterEach(() => {
  if (id != null) {
    for (const table of ["app_messages", "condition_facts"]) db.prepare(`DELETE FROM ${table} WHERE condition_key = ?`).run(historyGapsConditionKey(id));
    deleteTempCardMaster(id);
  }
  id = null;
  vi.useRealTimers();
  clearAggregationCache();
});

it("writes month ends and today's value of a card with statements and no plan", () => {
  const card = importOne();
  expect(planCount(card)).toBe(0);
  expect(anchors(card).length).toBeGreaterThan(0);
  expect(cardOwedUnknownWhy(card, TODAY)).toBeNull();
  const today = accountTodayValue(card);
  // What the last bill states.
  expect(today).not.toBeNull();
  expect(today!.value_clp).toBe(70000);
});

it("fills the month ends a database from before never had, at boot", () => {
  const card = importOne();
  const before = anchors(card);
  for (const table of ["valuations", "cc_owed_anchors"]) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(card);
  settleHistoryGaps();
  expect(anchors(card)).toEqual(before);
});

it("leaves values written apart from the statements as they are", () => {
  const card = importOne();
  for (const table of ["valuations", "cc_owed_anchors"]) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(card);
  db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2026-01-31', 12345, 'clp')`).run(card);
  expect(cardHasBillingLedger(card)).toBe(false);
  expect(upsertCreditCardValuationsFromLedger(card)).toBe(0);
  settleHistoryGaps();
  expect(db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ?`).all(card)).toEqual([{ as_of_date: "2026-01-31", value: 12345 }]);
  expect(cardOwedUnknownWhy(card, TODAY)).toBeNull();
});

it("reads unknown with its reason, not zero, for a card with no document", () => {
  id = createTempCardMaster({ issuer: "santander", last4: "7744", key: "vitest-no-document" });
  clearAggregationCache();
  expect(cardOwedUnknownWhy(id, TODAY)).toEqual({ no_statement: true });
  expect(accountTodayValue(id)).toBeNull();
  const row = buildDashboardAccountRow(id, "clp");
  expect(row).toMatchObject({ owed_unknown: { no_statement: true } });
  expect(row!.current_value ?? null).toBeNull();
});

it("drops a month end it wrote and no longer derives, owed or not, and none it did not write", () => {
  const card = importOne();
  const points = () => db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? ORDER BY as_of_date`).all(card);
  const before = points();
  for (const [day, amount] of [["2025-10-31", 0], ["2026-06-30", 0], ["2026-07-31", 5]] as const) {
    db.prepare(`INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, ?, 'clp', ?)`).run(card, day, amount);
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`).run(card, day, -amount);
  }
  upsertCreditCardValuationsFromLedger(card);
  expect(points()).toEqual(before);
  db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2025-10-31', 7, 'clp')`).run(card);
  upsertCreditCardValuationsFromLedger(card);
  expect(points()).toEqual([{ as_of_date: "2025-10-31", value: 7 }, ...before]);
});

const at = (today: string) => {
  vi.setSystemTime(new Date(`${today}T15:00:00Z`));
  clearAggregationCache();
};

it("states each statement's own balance at its month end, dollars in dollars", () => {
  const usd = parsedStatements([
    {
      card_group: "INTL", source_pdf: `2026-02-22 estado de cuenta USD tarjeta ${LAST4}.pdf`, statement_date: "22/02/2026", period_from: "22/01/2026", period_to: "22/02/2026",
      card_last4: LAST4, card_product: "MASTER", parser_layout: "international_usd", transaction_date: "10/02/2026", merchant: "VITEST NO PLAN", dedupe_key: "vitest-no-plan|usd",
      canonical_row_id: "vitest-no-plan|usd", currency: "usd", amount_usd: "25", amount_clp: "", statement_monto_facturado: "25", statement_deuda_total: "25",
    },
  ])[0]!;
  const file = [statement("2026-01", "2025-12", 50000), statement("2026-02", "2026-01", 70000), usd];
  db.transaction(() => importCardStatements(file))();
  const card = (id = resolveMasterAccountIdForImportCardLast4(LAST4)!);
  clearAggregationCache();
  expect(db.prepare(`SELECT currency, amount FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = '2026-02-28' ORDER BY currency`).all(card)).toEqual([
    { currency: "clp", amount: 70000 },
    { currency: "usd", amount: 25 },
  ]);
  expect(ccOwedByCurrencyAtYmd(card, TODAY)!.owed).toEqual({ clp: 70000, usd: 25 });
});

it("keeps a balance as today's debt only while its next statement can still be reported late", () => {
  const card = importOne();
  // March's statement is late from 7 April, and news for 60 days.
  at("2026-06-05");
  expect(cardOwedUnknownWhy(card, "2026-06-05")).toBeNull();
  expect(accountTodayValue(card)).not.toBeNull();
  at("2026-07-15");
  const why = { after: "2026-02-22", first_missing_month: "2026-03", last_missing_month: "2026-06" };
  expect(cardOwedUnknownWhy(card, "2026-02-22")).toBeNull();
  expect(cardOwedUnknownWhy(card, "2026-02-23")).toEqual(why);
  expect(accountTodayValue(card)).toBeNull();
  expect(buildDashboardAccountRow(card, "clp")).toMatchObject({ current_value: null, owed_unknown: why });
  expect(cardDebtGapSpans([card])).toEqual([{ from: "2026-02-23", to: "2026-07-15" }]);
  // The next statement on file, however late, says what is owed again.
  db.transaction(() => importCardStatements([statement("2026-01", "2025-12", 50000), statement("2026-02", "2026-01", 70000), statement("2026-06", "2026-05", 30000)]))();
  clearAggregationCache();
  expect(cardOwedUnknownWhy(card, "2026-07-15")).toBeNull();
});

it("goes on reading zero, not unknown, for a card whose last statement closed with nothing owed", () => {
  db.transaction(() => importCardStatements([statement("2026-01", "2025-12", 0), statement("2026-02", "2026-01", 0)]))();
  const card = (id = resolveMasterAccountIdForImportCardLast4(LAST4)!);
  at("2027-04-15");
  expect(cardOwedUnknownWhy(card, "2027-04-15")).toBeNull();
  expect(accountTodayValue(card)?.value_clp).toBe(0);
});

it("reads the bank's own recent reading of the card as an answer", () => {
  const card = importOne();
  at("2026-07-15");
  const capture = db.prepare(`INSERT INTO cc_bank_cupo_captures (source_file, observed_at) VALUES ('vitest-no-plan', '2026-07-10T12:00:00.000Z') RETURNING id`).pluck().get();
  try {
    db.prepare(
      `INSERT INTO cc_bank_cupo_snapshots (capture_id, account_id, currency, bank_account, plastic_last4, cupo_total, cupo_utilizado, cupo_disponible) VALUES (?, ?, 'clp', 'x', ?, 9, 7, 2)`
    ).run(capture, card, LAST4);
    clearAggregationCache();
    expect(cardOwedUnknownWhy(card, "2026-07-15")).toBeNull();
  } finally {
    db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE id = ?`).run(capture);
  }
});
