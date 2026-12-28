/** Accounts that moved money before their first document: which one is marked, by what, and until when. Synthetic accounts in 1813 (cards, whose documents print two-digit years, in 2013), each case rolled back. */
import { afterEach, beforeEach, expect, it } from "vitest";
import { accountEarlyHistory } from "./accountEarlyHistory.js";
import { settleAccountEarlyHistory } from "./accountEarlyHistorySettle.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { settleCardStatementGaps } from "./cards/cardStatementGapsSettle.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { historyGapsConditionKey, reportHistoryGapsAfterImport } from "./historyGapCondition.js";
import { settleHistoryGaps } from "./historyGapsSettle.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { dropHistoryNoticesOfGoneAccounts } from "./test/goneAccountNotices.js";
import { createTempCardMaster } from "./test/tempCardMaster.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

let seq = 0;
beforeEach(dropHistoryNoticesOfGoneAccounts);
afterEach(clearAggregationCache);

function account(slug: string): number {
  const key = `import:panel|vitest-early-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(slug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, key, key, key).lastInsertRowid);
}
/** Two accounts of one bank: its traspaso print on one can only mean the other. */
function checkingPair(): { bank: number; vista: number } {
  const pair = { bank: account("cash_eqs__cuenta_corriente"), vista: account("cash_eqs__cuenta_vista") };
  const number = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'vitest-bank', ?, 'clp')`);
  number.run(pair.bank, "900000026");
  number.run(pair.vista, "900000027");
  return pair;
}
const line = (accountId: number, day: string, amount: number, text: string) =>
  insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Agustinas|${text}|on:${day}|amt:${amount}|idx:${++seq}`, evidence: APP_EVIDENCE });
const cartola = (accountId: number, month: string) =>
  db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file) VALUES (?, ?, ?)`).run(accountId, month, `vitest-early-${++seq}.xlsx`);
const TO_VISTA = "Traspaso Internet a Cuenta Vista";
const dmy = (iso: string) => iso.split("-").reverse().join("/");
const bill = (card: number, from: string, to: string, currency: string) =>
  void db
    .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency) VALUES (?, 'A', ?, ?, ?, ?, ?)`)
    .run(card, `vitest-early-${++seq}.pdf`, dmy(to), dmy(from), dmy(to), currency);
function settled(): number[] {
  stateListingFactsOfFixtures();
  clearAggregationCache();
  return settleAccountEarlyHistory();
}

it("marks the account a line names before its first document, says so read, and ends when that document comes", () => {
  rolledBack(() => {
    const { bank, vista } = checkingPair();
    line(bank, "1813-03-05", -700, TO_VISTA);
    cartola(bank, "1813-03");
    settled();
    // No document of its own: nothing says when its history would start.
    expect(accountEarlyHistory(vista)).toBeNull();
    cartola(vista, "1813-06");
    stateListingFactsOfFixtures();
    clearAggregationCache();
    settleHistoryGaps();
    expect(accountEarlyHistory(vista)).toEqual({ before_day: "1813-06-01", first_evidence_day: "1813-03-05" });
    expect(accountEarlyHistory(bank)).toBeNull();
    expect(buildDashboardAccountRow(vista, "clp")).toMatchObject({ history_missing_before: "1813-06-01" });
    expect(hasOpenAppMessage(historyGapsConditionKey(vista))).toBe(true);
    expect(db.prepare(`SELECT read_at IS NOT NULL FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().get(historyGapsConditionKey(vista))).toBe(1);

    // An older statement that does not reach the line moves the mark at once; the one of its days ends it.
    cartola(vista, "1813-05");
    reportHistoryGapsAfterImport(vista);
    expect(accountEarlyHistory(vista)?.before_day).toBe("1813-05-01");
    ["1813-03", "1813-04"].forEach((m) => cartola(vista, m));
    reportHistoryGapsAfterImport(vista);
    expect(accountEarlyHistory(vista)).toBeNull();
    expect(hasOpenAppMessage(historyGapsConditionKey(vista))).toBe(false);
  });
});

it("marks nothing for a broker's deposit that names no account", () => {
  rolledBack(() => {
    const { bank } = checkingPair();
    const fund = account("brokerage_acciones");
    insertMovement({ accountId: fund, amount: 503, currency: "clp", occurredOn: "1813-02-10", note: `vitest-early ${++seq}`, flowKind: null, evidence: APP_EVIDENCE });
    cartola(bank, "1813-06");
    settled();
    expect(accountEarlyHistory(bank)).toBeNull();
  });
});

it("marks the card a payment can only mean, and one whose dollar statements start months earlier", () => {
  rolledBack(() => {
    // The generated person's cards start years after the payment.
    const { bank } = checkingPair();
    const paid = createTempCardMaster({ issuer: "santander", last4: "7746", key: "early-paid" });
    line(bank, "2013-03-05", -900, "PAGO TARJETA DE CREDITO");
    bill(paid, "2013-05-23", "2013-06-22", "clp");
    settled();
    expect(accountEarlyHistory(paid)).toEqual({ before_day: "2013-05-23", first_evidence_day: "2013-03-05" });
    // Two of them could be it: the one whose documents start first is.
    const twin = createTempCardMaster({ issuer: "santander", last4: "7747", key: "early-twin" });
    bill(twin, "2013-07-23", "2013-08-22", "clp");
    settled();
    expect(accountEarlyHistory(twin)).toBeNull();
    bill(twin, "2013-04-23", "2013-05-22", "usd");
    settled();
    expect(accountEarlyHistory(twin)).toEqual({ before_day: "2013-07-23", first_evidence_day: "2013-04-23" });
  });
});

it("marks no card for a payment that the card on file of those days does not list", () => {
  rolledBack(() => {
    const { bank } = checkingPair();
    const [covered, later] = [createTempCardMaster({ issuer: "santander", last4: "7744", key: "early-covered" }), createTempCardMaster({ issuer: "santander", last4: "7745", key: "early-newer" })];
    bill(covered, "2013-02-23", "2013-03-22", "clp");
    bill(later, "2013-08-23", "2013-09-22", "clp");
    line(bank, "2013-03-10", -900, "PAGO TARJETA DE CREDITO");
    settled();
    expect(accountEarlyHistory(later)).toBeNull();
  });
});

it("leaves a payment in a card's statement gap to that gap", () => {
  rolledBack(() => {
    const { bank } = checkingPair();
    const [gapped, later] = [createTempCardMaster({ issuer: "santander", last4: "7748", key: "early-gap" }), createTempCardMaster({ issuer: "santander", last4: "7749", key: "early-later" })];
    bill(gapped, "2012-12-23", "2013-01-22", "clp");
    bill(gapped, "2013-05-23", "2013-06-22", "clp");
    bill(later, "2013-08-23", "2013-09-22", "clp");
    line(bank, "2013-03-05", -900, "PAGO TARJETA DE CREDITO");
    expect(settleCardStatementGaps(gapped)).toBe(true);
    settled();
    expect(accountEarlyHistory(gapped)).toBeNull();
    expect(accountEarlyHistory(later)).toBeNull();
  });
});
