/** What an older card owes while nothing says whether a newer one replaced it: not known, and back once that is settled. Invented cards. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { accountTodayValue } from "../accountTodayValue.js";
import { appMessagesAttention, hasOpenAppMessage, raiseConditionOnce, resolveAppMessagesByHand } from "../appMessages.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { ccGroupLanesResponse } from "../ccGroupLanes.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { buildDashboardAccountRow } from "../dashboardAccounts.js";
import { buildDashboardCcUpcomingPayments } from "../dashboardCcUpcomingPayments.js";
import { db } from "../db.js";
import { linkedCreditCardClpForCashCardByDates } from "../linkedCreditCards.js";
import { CREDIT_CARD_GROUP_SLUG } from "../navTreeModel.js";
import { dropHistoryNoticesOfGoneAccounts } from "../test/goneAccountNotices.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { confirmOneCard, confirmTwoCards, withCardSplitQuestions } from "./cardAccountSplit.js";
import { openReplacement } from "./cardReplacements.js";

const [OLDER, NEWER] = ["7731", "7732"];
const KEY = `ingest-notice:card-account-split:${OLDER}-${NEWER}`;
const idOf = (last4: string) => resolveMasterAccountIdForImportCardLast4(last4)!;

/** A statement billing cuota `number` of a purchase in 6 of 5.000, bought on the plastic. */
function bill(last4: string, from: string, close: string, number: number, before = "7777"): CardCanonicalStatement {
  const key = `vitest-replacement|${last4}|${close}`;
  return parsedStatements([
    {
      card_group: "A", source_pdf: `${close.split("/").reverse().join("-")} estado de cuenta tarjeta ${last4}.pdf`,
      statement_date: close, period_from: from, period_to: close, card_last4: last4, card_product: "MASTER", parser_layout: "wide_master_simple",
      transaction_date: "15/01/2025", merchant: `VITEST REPLACED ${last4}`, dedupe_key: key, canonical_row_id: key, currency: "clp", amount_clp: "5000",
      installment_flag: "true", nro_cuota_current: String(number), nro_cuota_total: "6", valor_cuota_mensual_clp: "5000", monto_total_a_pagar_clp: "30000",
      statement_monto_facturado_anterior: before, statement_monto_facturado: "5000",
    },
  ])[0]!;
}

const FEBRUARY = bill(OLDER, "22/01/2025", "22/02/2025", 1);
const MAY = bill(NEWER, "22/04/2025", "22/05/2025", 1);
const importAll = (statements: CardCanonicalStatement[]) => {
  const details = db.transaction(() => importCardStatements(statements))();
  clearAggregationCache();
  return details;
};
const DAYS = ["2025-02-22", "2025-02-23", "2025-06-03"];
const linked = () => [...linkedCreditCardClpForCashCardByDates(DAYS).values()];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2025-06-03T15:00:00Z") });
  clearAggregationCache();
});
afterEach(() => {
  for (const last4 of [OLDER, NEWER]) {
    const id = resolveMasterAccountIdForImportCardLast4(last4);
    if (id != null) deleteTempCardMaster(id);
  }
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
  dropHistoryNoticesOfGoneAccounts();
  vi.useRealTimers();
  clearAggregationCache();
});

describe("a card another may have replaced", () => {
  it("owes what is not known after its last bill, in no total, until a person says they are two", () => {
    const none = linked();
    importAll([FEBRUARY]);
    const older = idOf(OLDER);
    const alone = linked().map((v, i) => v - none[i]!);
    expect(alone[0]).toBeGreaterThan(0);
    const value = accountTodayValue(older)!.value_clp;
    expect(value).toBeGreaterThan(0);

    expect(importAll([FEBRUARY, MAY]).split_cards).toMatchObject([{ older_last4: OLDER, newer_last4: NEWER, proven: false }]);
    expect(openReplacement(older)).toEqual({ newer_last4: NEWER, known_through: "2025-02-22", last_billing_month: "2025-02" });
    expect(accountTodayValue(older)).toBeNull();
    const row = buildDashboardAccountRow(older, "clp")!;
    expect(row).toMatchObject({ current_value: null, owed_unknown: { after: "2025-02-22", newer_last4: NEWER } });
    // The bill's own day is known; from the next one only the newer card counts.
    const owedByNewer = accountTodayValue(idOf(NEWER))!.value_clp;
    const open = linked().map((v, i) => v - none[i]!);
    expect(open[0]).toBe(alone[0]);
    expect(open[1]).toBe(0);
    expect(open[2]).toBe(owedByNewer);
    const page = creditCardInstallmentsResponse(older);
    expect(page.totals).toMatchObject({ total_remaining_principal: null, next_calendar_month_total: null });
    expect(page.months).toEqual([]);
    expect(page.historial_chart).toMatchObject([{ month: "2025-02", balance_total: null, cupo_en_cuotas: null }]);
    expect(page.billing_detail_by_month!.map((r) => r.billing_month)).toEqual(["2025-02"]);
    expect(buildDashboardCcUpcomingPayments().months.flatMap((m) => m.payments).filter((p) => p.account_id === older)).toEqual([]);
    const lanes = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, "clp");
    expect(lanes.cards.map((c) => c.account_id)).not.toContain(older);
    expect(lanes.owed_unknown?.filter((c) => !("no_statement" in c))).toMatchObject([{ account_id: older, after: "2025-02-22", newer_last4: NEWER }]);
    // The next import finds it as it was: asked about, and not known.
    expect(importAll([FEBRUARY, MAY]).split_cards).toHaveLength(1);
    expect(accountTodayValue(older)).toBeNull();

    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");
    confirmTwoCards(OLDER, NEWER);
    clearAggregationCache();
    expect(accountTodayValue(older)!.value_clp).toBe(value);
    expect(buildDashboardAccountRow(older, "clp")).not.toHaveProperty("owed_unknown");
    expect(linked().map((v, i) => v - none[i]!)).toEqual([alone[0], alone[1], alone[2]! + owedByNewer]);
    // Nobody is asked again, and nothing joins them.
    expect(importAll([FEBRUARY, MAY]).split_cards).toBeUndefined();
    expect(accountTodayValue(older)!.value_clp).toBe(value);
  });

  it("stays unknown, listed and asked about when its notice is closed by hand", () => {
    importAll([FEBRUARY, MAY]);
    const raise = (fact: string) => raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest", { facts: [fact] });
    raise("doubt");
    expect(resolveAppMessagesByHand(KEY)).toBe(1);
    expect(importAll([FEBRUARY, MAY]).split_cards).toMatchObject([{ proven: false, debt_unknown: true }]);
    expect(raise("doubt")).toBe(false);
    expect(accountTodayValue(idOf(OLDER))).toBeNull();
    const listed = () => withCardSplitQuestions(appMessagesAttention()).acknowledged.filter((c) => c.condition_key === KEY);
    expect(listed()).toMatchObject([{ facts: ["doubt"], card_split_question: { older_last4: OLDER, newer_last4: NEWER } }]);
    // A proof the import could not act on is news.
    expect(raise("proof")).toBe(true);
    resolveAppMessagesByHand(KEY);
    confirmTwoCards(OLDER, NEWER);
    clearAggregationCache();
    expect(listed()).toEqual([]);
    expect(hasOpenAppMessage(KEY)).toBe(false);
    expect(accountTodayValue(idOf(OLDER))).not.toBeNull();
  });

  it("owes what is not known too while a proven pair cannot be joined", () => {
    importAll([FEBRUARY, MAY]);
    // A statement of the newer account that overlaps the older one's month: the join is refused.
    db.prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, currency) VALUES (?, 'A', 'vitest replacement.pdf', '22/02/2025', ?, 'clp')`).run(idOf(NEWER), NEWER);
    const details = importAll([FEBRUARY, bill(NEWER, "22/02/2025", "22/03/2025", 1, "5000"), MAY]);
    expect(details.report.join("\n")).toMatch(/both billed at once/);
    expect(details.split_cards).toMatchObject([{ older_last4: OLDER, newer_last4: NEWER, proven: true, debt_unknown: true }]);
    expect(accountTodayValue(idOf(OLDER))).toBeNull();
    expect(accountTodayValue(idOf(NEWER))).not.toBeNull();
  });

  it("is no doubt any more once a person says they are one, or the statements stop suggesting it", () => {
    importAll([FEBRUARY, MAY]);
    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");
    const { account_id } = confirmOneCard(OLDER, NEWER);
    clearAggregationCache();
    expect(openReplacement(account_id)).toBeNull();
    expect(accountTodayValue(account_id)).not.toBeNull();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM card_replacements`).get()).toEqual({ n: 0 });
  });

  it("is joined by a proof that arrives later, and its debt is known again", () => {
    importAll([FEBRUARY, MAY]);
    const older = idOf(OLDER);
    expect(accountTodayValue(older)).toBeNull();
    // March's bill of the new plastic carries February's close on.
    const details = importAll([FEBRUARY, bill(NEWER, "22/02/2025", "22/03/2025", 1, "5000"), MAY]);
    expect(details.split_cards).toBeUndefined();
    expect(idOf(NEWER)).toBe(older);
    expect(openReplacement(older)).toBeNull();
    expect(accountTodayValue(older)).not.toBeNull();
  });

  it("a proof on paper does not join two cards a person said are two", () => {
    importAll([FEBRUARY, MAY]);
    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");
    confirmTwoCards(OLDER, NEWER);
    const link = bill(NEWER, "22/02/2025", "22/03/2025", 1, "5000");
    const details = importAll([FEBRUARY, link, MAY]);
    expect(details.report.join("\n")).toMatch(/a person said they are two cards/);
    expect(details.split_cards).toBeUndefined();
    expect(idOf(NEWER)).not.toBe(idOf(OLDER));
  });
});
