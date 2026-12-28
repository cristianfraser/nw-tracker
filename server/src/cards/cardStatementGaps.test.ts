/** Billing months of a card with no statement on file: which are gaps, what the card owes meanwhile, and who hears. Invented card. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { accountTodayValue } from "../accountTodayValue.js";
import { hasOpenAppMessage, resolveAppMessagesByHand } from "../appMessages.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { ccGroupLanesResponse } from "../ccGroupLanes.js";
import { ccOwedByCurrencyAtYmd, ccRevaluationCostByDate } from "../ccOwedWalk.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { buildDashboardAccountRow } from "../dashboardAccounts.js";
import { db } from "../db.js";
import { accountDailySeriesResponse, groupDailySeriesResponse, type AccountDailySeriesRow } from "../groupDailySeriesResponse.js";
import { historyGapsConditionKey } from "../historyGapCondition.js";
import { settleHistoryGaps } from "../historyGapsSettle.js";
import { CREDIT_CARD_GROUP_SLUG } from "../navTreeModel.js";
import { dropHistoryNoticesOfGoneAccounts } from "../test/goneAccountNotices.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { cardOwedUnknownWhy } from "./cardDebtKnown.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { deleteMovements, insertMovement } from "../movementWrites.js";
import { buildCcGlanceForAccount } from "../ccGlance.js";
import { buildDashboardCcUpcomingPayments } from "../dashboardCcUpcomingPayments.js";
import { cardStatementGaps, cardStatementGapSpans, cardStatementGapsOf, type GapStatement } from "./cardStatementGaps.js";

const LAST4 = "7741";
const card = () => resolveMasterAccountIdForImportCardLast4(LAST4)!;
const key = () => historyGapsConditionKey(card());

function bill(month: string, before: string, opts: { usd?: boolean; amount?: number; cuota?: number; paidOn?: string } = {}): CardCanonicalStatement {
  const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;
  const id = `vitest-card-gap|${opts.usd ? "usd" : "clp"}|${month}`;
  const amount = opts.amount ?? 4000;
  const money: Record<string, string> = opts.usd ? { currency: "usd", amount_usd: String(amount), amount_clp: "" } : { currency: "clp", amount_clp: String(amount) };
  return parsedStatements([
    {
      card_group: "A", source_pdf: `${month}-22 estado de cuenta ${opts.usd ? "USD " : ""}tarjeta ${LAST4}.pdf`,
      statement_date: dmy(month), period_from: dmy(before), period_to: dmy(month), card_last4: LAST4, card_product: "MASTER",
      parser_layout: opts.usd ? "international_usd" : "wide_master_simple",
      transaction_date: dmy(month), merchant: "VITEST CARD GAP", dedupe_key: id, canonical_row_id: id, ...money,
      statement_monto_facturado: String(amount),
      statement_deuda_total: String(amount),
      ...(opts.paidOn != null ? { statement_monto_pagado_anterior: String(-amount), statement_monto_pagado_anterior_date: opts.paidOn } : {}),
      // A plan has the card's values worked out from its statements.
      ...(opts.cuota != null
        ? { transaction_date: "15/01/2025", installment_flag: "true", nro_cuota_current: String(opts.cuota), nro_cuota_total: "6", valor_cuota_mensual_clp: String(amount), monto_total_a_pagar_clp: String(6 * amount) }
        : {}),
    },
  ])[0]!;
}
const cuota = (month: string, before: string, n: number) => bill(month, before, { cuota: n });
const importAll = (statements: CardCanonicalStatement[]) => {
  db.transaction(() => importCardStatements(statements))();
  clearAggregationCache();
};
const [JAN, FEB, MAR, APR, MAY] = [bill("2025-01", "2024-12"), bill("2025-02", "2025-01"), bill("2025-03", "2025-02"), bill("2025-04", "2025-03"), bill("2025-05", "2025-04")];
const at = (iso: string) => {
  vi.setSystemTime(new Date(`${iso}T15:00:00Z`));
  clearAggregationCache();
};

beforeEach(() => {
  dropHistoryNoticesOfGoneAccounts();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-03T15:00:00Z") });
  clearAggregationCache();
});
afterEach(() => {
  const id = resolveMasterAccountIdForImportCardLast4(LAST4);
  if (id != null) {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(historyGapsConditionKey(id));
    db.prepare(`DELETE FROM condition_facts WHERE condition_key = ?`).run(historyGapsConditionKey(id));
    deleteTempCardMaster(id);
  }
  vi.useRealTimers();
  clearAggregationCache();
});

const PERIODS: Record<string, [string, string]> = { "2025-01": ["2024-12-23", "2025-01-22"], "2025-02": ["2025-01-23", "2025-02-22"], "2025-03": ["2025-02-23", "2025-03-22"], "2025-04": ["2025-03-23", "2025-04-22"], "2025-05": ["2025-04-23", "2025-05-22"] };
const stated = (month: string, over: Partial<GapStatement> = {}): GapStatement => ({
  currency: "usd", billing_month: month, period: { from: PERIODS[month]![0], to: PERIODS[month]![1] }, closing: 5, previous: 5, previous_paid: 0, ...over,
});
const months = (statements: GapStatement[], frame = "clp", others: string[] = []) =>
  cardStatementGapsOf(statements, frame, { otherCurrencyMonths: new Set(others), knownFrom: (g) => g.to_day }).map((g) => [g.first_missing_month, g.last_missing_month]);

describe("which months are missing", () => {
  it("reads the printed periods, whatever the order, with the days repeated or an overlap", () => {
    expect(months([stated("2025-02"), stated("2025-01"), stated("2025-03", { period: { from: "2025-02-20", to: "2025-03-22" } })])).toEqual([]);
    expect(months([stated("2025-04"), stated("2025-01")])).toEqual([["2025-02", "2025-03"]]);
    // A cycle that moved leaves days and no month between.
    expect(months([stated("2025-01"), stated("2025-02", { period: { from: "2025-01-29", to: "2025-02-26" } })])).toEqual([]);
    // A statement with no printed period answers for its month.
    expect(months([stated("2025-01"), stated("2025-02", { period: null }), stated("2025-03")])).toEqual([]);
  });

  it("raises nothing for a month its neighbours prove had no bill", () => {
    const zero = { closing: 0, previous: 0 };
    expect(months([stated("2025-01", zero), stated("2025-03", zero)])).toEqual([]);
    // Equal balances, or a payment of a bill in between, prove none.
    expect(months([stated("2025-01"), stated("2025-03")])).toEqual([["2025-02", "2025-02"]]);
    expect(months([stated("2025-01", zero), stated("2025-03", { ...zero, previous_paid: -5 })])).toEqual([["2025-02", "2025-02"]]);
    // Nor a statement that prints no payment line.
    expect(months([stated("2025-01", zero), stated("2025-03", { ...zero, previous_paid: null })])).toEqual([["2025-02", "2025-02"]]);
    // A month on file with no printed period is not among the missing ones.
    expect(months([stated("2025-01"), stated("2025-02", { period: null }), stated("2025-04")])).toEqual([["2025-03", "2025-03"]]);
    // Several months: only where the card was billed in its own currency in each.
    expect(months([stated("2025-01", zero), stated("2025-04", zero)], "clp", ["2025-02", "2025-03"])).toEqual([]);
    expect(months([stated("2025-01", zero), stated("2025-04", zero)], "clp", ["2025-02"])).toEqual([["2025-02", "2025-03"]]);
    expect(months([stated("2025-01", zero), stated("2025-04", zero)], "usd", ["2025-02", "2025-03"])).toEqual([["2025-02", "2025-03"]]);
  });
});

describe("the gaps on file", () => {
  const gaps = () => cardStatementGaps(card()).map(({ currency, first_missing_month, last_missing_month, from_day, to_day }) => [currency, first_missing_month, last_missing_month, from_day, to_day]);

  it("are the same whatever order the statements arrive in, and go when the missing ones come", () => {
    const twins = ["2025-01", "2025-02", "2025-03", "2025-04", "2025-05"].map((m, i) => bill(m, i === 0 ? "2024-12" : `2025-0${i}`, { usd: true, amount: 7 }));
    const wanted = [["clp", "2025-02", "2025-04", "2025-01-23", "2025-04-21"]];
    importAll([JAN, MAY, ...twins]);
    expect(gaps()).toEqual(wanted);
    deleteTempCardMaster(card());
    clearAggregationCache();
    importAll([MAY]);
    expect(gaps()).toEqual([]);
    importAll([MAY, ...twins]);
    importAll([MAY, ...twins, JAN]);
    expect(gaps()).toEqual(wanted);

    importAll([JAN, MAR, MAY, ...twins]);
    expect(gaps().map((g) => g.slice(0, 3))).toEqual([["clp", "2025-02", "2025-02"], ["clp", "2025-04", "2025-04"]]);
    expect(hasOpenAppMessage(key())).toBe(true);
    importAll([JAN, FEB, MAR, APR, MAY, ...twins]);
    expect(gaps()).toEqual([]);
    expect(hasOpenAppMessage(key())).toBe(false);
  });
});

describe("what the card owes in a gap", () => {
  it("is not known until a later bill states it, in the value, the series, the rows and the charts", () => {
    importAll([cuota("2025-01", "2024-12", 1), cuota("2025-02", "2025-01", 2), cuota("2025-05", "2025-04", 5), cuota("2025-06", "2025-05", 6)]);
    const id = card();
    const owed = (day: string) => ccOwedByCurrencyAtYmd(id, day)?.owed.clp ?? null;
    expect(cardStatementGaps(id)).toMatchObject([{ from_day: "2025-02-23", to_day: "2025-04-21", known_from: "2025-04-22" }]);
    expect(["2025-02-22", "2025-02-23", "2025-04-21", "2025-04-22", "2025-05-31"].map((d) => owed(d) == null)).toEqual([false, true, true, false, false]);
    // Nothing in it, nor its two edges, counts as profit or loss.
    for (const unit of ["clp", "usd"]) {
      expect([...ccRevaluationCostByDate(id, unit).keys()].filter((d) => d >= "2025-02-23" && d <= "2025-04-22")).toEqual([]);
    }
    // The day series: no value inside, one again after, and the debt leaving and returning is a flow.
    const row = db
      .prepare(`SELECT a.id AS account_id, a.name, g.slug AS bucket_slug, a.import_key FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`)
      .get(id) as AccountDailySeriesRow;
    const days = accountDailySeriesResponse(row, "clp", 600, true);
    const group = groupDailySeriesResponse(CREDIT_CARD_GROUP_SLUG, "clp", 600, true)!;
    const on = (series: { points: readonly { as_of_date: string; value: number | null; pl: number | null }[] }, day: string) => series.points.find((p) => p.as_of_date === day)!;
    expect(["2025-02-22", "2025-02-23", "2025-04-21", "2025-04-22"].map((d) => on(days, d).value == null)).toEqual([false, true, true, false]);
    expect(on(days, "2025-02-22").value).toBeGreaterThan(0);
    for (const d of ["2025-02-23", "2025-04-22"]) {
      expect(on(days, d).pl).toBeNull();
      expect(on(group, d).pl ?? 0).toBeCloseTo(0, 0);
    }
    for (const series of [days, group]) expect(series).toMatchObject({ cc_statement_gaps: [{ from: "2025-02-23", to: "2025-04-21" }] });
    const page = creditCardInstallmentsResponse(id);
    expect(page.statement_gaps).toEqual([{ from: "2025-02-23", to: "2025-04-21" }]);
    expect(page.historial_chart!.filter((p) => p.month >= "2025-02" && p.month <= "2025-05").map((p) => [p.month, p.balance_total == null])).toEqual([
      ["2025-02", true], ["2025-03", true], ["2025-04", false], ["2025-05", false],
    ]);
    expect(cardStatementGapSpans([id, id])).toEqual(page.statement_gaps);
  });

  it("is known from the first day of the next bill, as with every statement on file, and today whatever is missing", () => {
    const all = ["2025-01", "2025-02", "2025-03", "2025-04", "2025-05"].map((m, i) =>
      bill(m, i === 0 ? "2024-12" : `2025-0${i}`, { cuota: i + 1, ...(i > 0 ? { paidOn: `${m}-05` } : {}) })
    );
    const days = ["2025-04-22", "2025-04-23", "2025-04-30", "2025-05-05", "2025-05-22", "2025-05-26"];
    const owed = () => days.map((d) => ccOwedByCurrencyAtYmd(card(), d)?.owed.clp ?? null);
    at("2025-05-26");
    importAll(all);
    const [full, today] = [owed(), accountTodayValue(card())!.value_clp];
    expect(full).not.toContain(null);
    deleteTempCardMaster(card());
    clearAggregationCache();
    importAll([all[0]!, all[1]!]);
    // Nothing later on file: a statement that is only late opens no gap.
    expect(cardStatementGaps(card())).toEqual([]);
    expect(accountTodayValue(card())).not.toBeNull();
    importAll([all[0]!, all[1]!, all[4]!]);
    expect(cardStatementGaps(card())).toMatchObject([{ first_missing_month: "2025-03", last_missing_month: "2025-04", next_month: "2025-05" }]);
    expect([owed(), accountTodayValue(card())!.value_clp]).toEqual([full, today]);
    expect(buildDashboardAccountRow(card(), "clp")).not.toHaveProperty("owed_unknown");
    expect(ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, "clp").owed_unknown ?? []).not.toContainEqual(expect.objectContaining({ account_id: card() }));
    // The missing ones arrive: nothing of the gap stays.
    importAll(all);
    expect(owed()).toEqual(full);
    expect(db.prepare(`SELECT 1 FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = '2025-04-22'`).get(card())).toBeUndefined();
  });

  it("leaves out only the currency with no statement when that is not the card's own", () => {
    const usd = (m: string, before: string) => bill(m, before, { usd: true, amount: 7 });
    importAll([
      ...["08", "09", "10", "11"].map((m, i) => cuota(`2025-${m}`, `2025-0${i + 7}`.replace("010", "10"), i + 1)),
      usd("2025-08", "2025-07"), usd("2025-09", "2025-08"), usd("2025-11", "2025-10"),
    ]);
    const owed = (day: string) => ccOwedByCurrencyAtYmd(card(), day)!.owed;
    expect(cardStatementGaps(card())).toMatchObject([{ currency: "usd", first_missing_month: "2025-10" }]);
    expect(owed("2025-09-22").usd).toBeGreaterThan(0);
    expect(owed("2025-10-10")).not.toHaveProperty("usd");
    expect(owed("2025-10-10").clp).toBeGreaterThan(0);
    // Bought within the bill after the gap: nothing owed on its first day, and the purchase from its own.
    expect([owed("2025-10-22").usd ?? 0, owed("2025-11-22").usd]).toEqual([0, 7]);
    expect([...ccRevaluationCostByDate(card(), "clp").keys()].filter((d) => d >= "2025-09-23" && d <= "2025-10-22")).toEqual([]);
  });
});

it("shows no open month, payment to come or plan balance of a card whose statements stopped while it owed", () => {
  importAll([cuota("2025-01", "2024-12", 1), cuota("2025-02", "2025-01", 2), cuota("2025-03", "2025-02", 3)]);
  const shown = (today: string) => {
    at(today);
    const page = creditCardInstallmentsResponse(card());
    return {
      unknown: cardOwedUnknownWhy(card(), today) != null,
      glance: buildCcGlanceForAccount(card()) != null,
      upcoming: JSON.stringify(buildDashboardCcUpcomingPayments()).includes(`"account_id":${card()},`),
      plans: page.totals.total_remaining_principal != null || page.totals.next_calendar_month_total != null,
      last: [page.months, page.billing_detail_by_month!, page.facturaciones!].map((rows) => rows.map((r) => ("month" in r ? r.month : r.billing_month)).sort().at(-1)! > "2025-03"),
    };
  };
  expect(shown("2025-04-10")).toEqual({ unknown: false, glance: true, upcoming: true, plans: true, last: [true, true, true] });
  const walked = ["2025-02-10", "2025-03-22"].map((d) => ccOwedByCurrencyAtYmd(card(), d)!.owed);
  // The last cuota's month has passed too: that the ones since the last statement were paid is on no document.
  expect(shown("2025-08-15")).toEqual({ unknown: true, glance: false, upcoming: false, plans: false, last: [false, false, false] });
  // Every day up to the last statement keeps its value, and the debt leaving the totals is no gain.
  expect(["2025-02-10", "2025-03-22"].map((d) => ccOwedByCurrencyAtYmd(card(), d)!.owed)).toEqual(walked);
  const payer = db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug LIKE '%cuenta_corriente' AND a.cash_currency IS NULL ORDER BY a.id LIMIT 1`).pluck().get() as number;
  // The last bill paid from the bank, which no statement prints.
  const payment = insertMovement({ fromAccountId: payer, toAccountId: card(), amount: 4000, currency: "clp", occurredOn: "2025-04-08", evidence: APP_EVIDENCE });
  try {
    clearAggregationCache();
    const { points } = groupDailySeriesResponse(CREDIT_CARD_GROUP_SLUG, "clp", 600, true)!;
    for (const d of ["2025-03-23", "2025-04-08"]) expect(points.find((p) => p.as_of_date === d)!.pl ?? 0).toBeCloseTo(0, 0);
    expect(cardOwedUnknownWhy(card(), "2025-08-15")).toMatchObject({ after: "2025-03-22" });
  } finally {
    deleteMovements([payment]);
  }
});

describe("who hears of a gap", () => {
  const unread = () => db.prepare(`SELECT 1 FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL AND read_at IS NULL`).get(key()) !== undefined;

  it("an old one is listed already read, and closed by hand it stays closed until another month is missing", () => {
    importAll([JAN, MAR]);
    expect(hasOpenAppMessage(key())).toBe(true);
    expect(unread()).toBe(false);
    resolveAppMessagesByHand(key());
    settleHistoryGaps();
    expect(hasOpenAppMessage(key())).toBe(false);
    importAll([JAN, MAR, MAY]);
    expect(hasOpenAppMessage(key())).toBe(true);
    expect(unread()).toBe(false);
  });

  it("a recent one is unread, also when an old one was already listed", () => {
    at("2025-05-26");
    importAll([bill("2024-01", "2023-12"), bill("2024-03", "2024-02"), bill("2024-04", "2024-03"), ...["05", "06", "07", "08", "09", "10", "11", "12"].map((m, i) => bill(`2024-${m}`, `2024-${String(i + 4).padStart(2, "0")}`)), JAN, FEB, MAR]);
    expect(hasOpenAppMessage(key())).toBe(true);
    expect(unread()).toBe(false);
    importAll([MAY]);
    expect(hasOpenAppMessage(key())).toBe(true);
    expect(unread()).toBe(true);
  });

  const OLD_GAP = [bill("2024-01", "2023-12"), bill("2024-03", "2024-02"), bill("2024-04", "2024-03"), ...["05", "06", "07", "08", "09", "10", "11", "12"].map((m, i) => bill(`2024-${m}`, `2024-${String(i + 4).padStart(2, "0")}`)), JAN, FEB, MAR];

  it("is read once the recent month arrives and only old ones are missing, as when they came in order", () => {
    at("2025-05-26");
    importAll([...OLD_GAP, MAY]);
    expect(unread()).toBe(true);
    importAll([APR]);
    expect([hasOpenAppMessage(key()), unread()]).toEqual([true, false]);
    // In order, nothing was ever unread.
    deleteTempCardMaster(card());
    dropHistoryNoticesOfGoneAccounts();
    importAll([...OLD_GAP, APR]);
    importAll([MAY]);
    expect([hasOpenAppMessage(key()), unread()]).toEqual([true, false]);
  });

  it("a recent one a person read stays read, however often it is worked out again", () => {
    at("2025-05-26");
    importAll([...OLD_GAP, MAY]);
    db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE condition_key = ?`).run(key());
    settleHistoryGaps();
    importAll([MAY]);
    expect([hasOpenAppMessage(key()), unread()]).toEqual([true, false]);
  });
});
