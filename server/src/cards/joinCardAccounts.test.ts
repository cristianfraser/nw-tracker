import { afterEach, describe, expect, it } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { appMessagesAttention, hasOpenAppMessage, raiseConditionOnce, resolveAppMessages, resolveAppMessagesByHand } from "../appMessages.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { checkingAccountId } from "../checkingCartolaImport.js";
import { db } from "../db.js";
import { debitCanFund } from "../flows/debitClaims.js";
import { liderMasterAccountId } from "../liderCardLines.js";
import { insertMovement } from "../movementWrites.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { acceptUnverifiedStatement, unverifiedStatementsOf } from "./statementAcceptance.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";
import { confirmOneCard, withCardSplitQuestions } from "./cardAccountSplit.js";
import { ACCOUNT_COLUMNS_WITHOUT_KEY, joinCardAccounts } from "./joinCardAccounts.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

const OLDER = "7761";
const NEWER = "7762";
const KEY = `ingest-notice:card-account-split:${OLDER}-${NEWER}`;
const idOf = (last4: string) => resolveMasterAccountIdForImportCardLast4(last4);
const importAll = (statements: readonly CardCanonicalStatement[]) => db.transaction(() => importCardStatements(statements))();

afterEach(() => {
  db.prepare(`DELETE FROM movements WHERE note = 'vitest join'`).run();
  for (const last4 of [OLDER, NEWER]) {
    const id = idOf(last4);
    if (id != null) deleteTempCardMaster(id);
  }
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
  clearAggregationCache();
});

/** A statement of one plastic with the cuota `number` of a purchase in 6 of 5.000. */
function bill(last4: string, from: string, close: string, number: number, layout = "wide_master_simple"): CardCanonicalStatement {
  const key = `vitest-join|${last4}|${close}`;
  return parsedStatements([
    {
      card_group: layout.startsWith("bci") ? "BCI" : "A",
      source_pdf: `${close.split("/").reverse().join("-")} estado de cuenta tarjeta ${last4}.pdf`,
      statement_date: close,
      period_from: from,
      period_to: close,
      card_last4: last4,
      card_product: "MASTER",
      parser_layout: layout,
      transaction_date: "15/01/2025",
      merchant: "VITEST JOIN",
      dedupe_key: key,
      canonical_row_id: key,
      currency: "clp",
      amount_clp: "5000",
      installment_flag: "true",
      nro_cuota_current: String(number),
      nro_cuota_total: "6",
      valor_cuota_mensual_clp: "5000",
      monto_total_a_pagar_clp: "30000",
      statement_monto_facturado_anterior: "7777",
      statement_monto_facturado: "5000",
    },
  ])[0]!;
}

const FEBRUARY = bill(OLDER, "22/01/2025", "22/02/2025", 1);
const MAY = bill(NEWER, "22/04/2025", "22/05/2025", 4);

/** A dollar statement that prints no total, so no check verifies it. */
function dollarBill(last4: string, from: string, close: string): CardCanonicalStatement {
  const key = `vitest-join-usd|${last4}|${close}`;
  return parsedStatements([
    {
      card_group: "INTL", card_last4: last4, source_pdf: `${close.split("/").reverse().join("-")} estado de cuenta tarjeta usd ${last4}.pdf`,
      statement_date: close, period_from: from, period_to: close, transaction_date: close, merchant: "VITEST JOIN APP", amount_usd: "9,99",
      installment_flag: "false", dedupe_key: key, row_id: key, currency: "usd", parser_layout: "international_usd", statement_saldo_anterior: "0,00",
    },
  ])[0]!;
}

/** A purchase of its own on the account's statement; returns its flow. */
function insertLine(accountId: number, merchant: string): number {
  const id = db
    .prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, dedupe_key)
       SELECT id, statement_date, ?, 100, 'clp', ? FROM cc_statements WHERE account_id = ? LIMIT 1`
    )
    .run(merchant, `vitest-join-line|${merchant}`, accountId).lastInsertRowid;
  return db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).pluck().get(id) as number;
}

/** Each plastic imported alone, so nothing linked them. */
function twoAccounts(): [number, number] {
  importAll([MAY]);
  importAll([FEBRUARY]);
  expect(idOf(OLDER)).not.toBe(idOf(NEWER));
  return [idOf(OLDER)!, idOf(NEWER)!];
}

describe("joinCardAccounts", () => {
  it("moves everything to the older plastic's account, and a purchase both billed is one plan", () => {
    const [older, newer] = twoAccounts();
    expect(joinCardAccounts(newer, older)).toBe(older);
    expect(idOf(NEWER)).toBe(older);
    expect(db.prepare(`SELECT 1 FROM accounts WHERE id = ?`).get(newer)).toBeUndefined();
    const plans = db.prepare(`SELECT id FROM cc_installment_purchases WHERE account_id = ?`).all(older) as { id: number }[];
    expect(plans).toHaveLength(1);
    expect(
      db.prepare(`SELECT cuota_current AS k, statement_period_month AS month, COALESCE(parser_row_id LIKE 'synthetic:%', 0) AS inferred FROM cc_installment_payments WHERE purchase_id = ? ORDER BY 1`).all(plans[0]!.id)
    ).toEqual([
      { k: 1, month: "2025-02", inferred: 0 },
      { k: 2, month: "2025-03", inferred: 1 },
      { k: 3, month: "2025-04", inferred: 1 },
      { k: 4, month: "2025-05", inferred: 0 },
    ]);
  });

  it("refuses two accounts with a statement of one close, and writes nothing", () => {
    const [older, newer] = twoAccounts();
    db.prepare(`UPDATE cc_statements SET statement_date = '22/02/2025' WHERE account_id = ?`).run(newer);
    expect(() => joinCardAccounts(older, newer)).toThrow(/both billed at once \(statements closed 2025-02-22 and 2025-02-22\): they are two cards/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_statements WHERE account_id = ?`).get(newer)).toEqual({ n: 1 });
  });

  it("refuses two accounts that billed at once on different days", () => {
    const [older, newer] = twoAccounts();
    db.prepare(`UPDATE cc_statements SET period_from = '10/02/2025', statement_date = '10/03/2025' WHERE account_id = ?`).run(newer);
    expect(() => joinCardAccounts(older, newer)).toThrow(/both billed at once/);
  });

  it("keeps the newer account's «closed on», not the older one's: the card went on", () => {
    const [older, newer] = twoAccounts();
    const mark = db.prepare(`INSERT INTO card_closed_marks (account_id, closed_on) VALUES (?, ?)`);
    mark.run(older, "2025-03-01");
    mark.run(newer, "2025-07-01");
    db.prepare(`INSERT INTO card_paid_in_full (account_id, currency, paid_on) VALUES (?, 'clp', '2025-03-01'), (?, 'clp', '2025-06-01')`).run(older, newer);
    expect(joinCardAccounts(older, newer)).toBe(older);
    expect(db.prepare(`SELECT account_id, closed_on FROM card_closed_marks WHERE account_id IN (?, ?)`).all(older, newer)).toEqual([{ account_id: older, closed_on: "2025-07-01" }]);
    expect(db.prepare(`SELECT 1 FROM card_paid_in_full WHERE account_id IN (?, ?)`).get(older, newer)).toBeUndefined();
  });

  it("leaves nothing that names the account that goes, and ends its open conditions", () => {
    const [older, newer] = twoAccounts();
    const keys = [`late-document:${newer}:cc_statement:clp:2025-06`, `bank-cupo:${newer}:clp`];
    for (const key of keys) raiseConditionOnce(key, "vitest join", "vitest");
    db.prepare(`INSERT INTO late_document_notifications (account_id, document_kind, currency, month) VALUES (?, 'cc_statement', 'clp', '2025-06')`).run(newer);
    // Both accounts carry the bank's figures of the day and a check's standing difference.
    for (const id of [older, newer]) {
      db.prepare(`INSERT INTO bank_difference_notices (family, account_id, currency) VALUES ('cupo', ?, 'clp')`).run(id);
      db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2025-06-03', 1, 'clp')`).run(id);
    }
    joinCardAccounts(older, newer);
    expect(keys.filter(hasOpenAppMessage)).toEqual([]);
    const naming = db
      .prepare(`SELECT m.name AS "table", c.name AS "column" FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name LIKE '%account_id' AND m.name <> 'mark_input_changes'`)
      .all() as { table: string; column: string }[];
    expect(naming.filter((c) => c.column !== "expense_account_id" && db.prepare(`SELECT 1 FROM "${c.table}" WHERE "${c.column}" = ?`).get(newer)).map((c) => `${c.table}.${c.column}`)).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM liability_group_items WHERE account_id = ?`).get(older)).toEqual({ n: 1 });
    db.prepare(`DELETE FROM app_messages WHERE title = 'vitest join'`).run();
  });

  it("keeps a person's acceptance of a statement of either account, through the next import too", () => {
    const [older, newer] = twoAccounts();
    const dollars = [dollarBill(OLDER, "22/01/2025", "22/02/2025"), dollarBill(NEWER, "22/04/2025", "22/05/2025")];
    const corpus = [FEBRUARY, MAY, ...dollars];
    importAll(corpus);
    for (const id of [older, newer]) {
      const [s] = unverifiedStatementsOf(id);
      acceptUnverifiedStatement(id, s!.statement_id, s!.basis);
    }
    const acceptances = () =>
      db.prepare(`SELECT a.* FROM cc_statement_acceptances a JOIN cc_statements s ON s.id = a.statement_id WHERE s.account_id = ? ORDER BY 1`).all(older) as object[];
    joinCardAccounts(older, newer);
    const kept = acceptances();
    expect(kept).toHaveLength(2);
    const next = importAll(corpus);
    expect(acceptances()).toEqual(kept);
    expect(unverifiedStatementsOf(older).map((s) => s.acceptance?.stands)).toEqual([true, true]);
    expect(next.accounts.flatMap((a) => a.unverified_standing ?? [])).toEqual([]);
  });

  it("ends the notices that name either account, those closed by hand too, and leaves no key with two open rows", () => {
    const [older, newer] = twoAccounts();
    const unverified = (id: number) => `ingest-notice:card-statement-unverified:account${id}-clp-2025-05`;
    const byPlastic = `ingest-notice:card-statement-unverified:${NEWER}-usd-2025-05`;
    const closed = [`bank-cupo:${newer}:usd`, unverified(newer), KEY];
    // Longer ids that begin alike are other accounts'.
    const others = [unverified(Number(`${newer}0`)), byPlastic];
    const open = [unverified(older), `card-history:${newer}:2025-05`, `card-parts:${newer}:clp`];
    for (const key of [...closed, ...others, ...open]) raiseConditionOnce(key, "vitest join", "vitest", { facts: ["vitest"] });
    for (const key of closed) expect(resolveAppMessagesByHand(key)).toBe(1);
    joinCardAccounts(older, newer);
    expect(closed.flatMap(acknowledgedConditionKeys)).toEqual([]);
    expect(open.filter(hasOpenAppMessage)).toEqual([]);
    expect(others.filter(hasOpenAppMessage)).toEqual(others);
    raiseConditionOnce(byPlastic, "vitest join", "vitest again", { facts: ["vitest"] });
    raiseConditionOnce(unverified(older), "vitest join", "vitest", { facts: ["vitest"] });
    expect(
      db.prepare(`SELECT condition_key FROM app_messages WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1`).all()
    ).toEqual([]);
    for (const key of [...others, unverified(older)]) resolveAppMessages(key);
    db.prepare(`DELETE FROM app_messages WHERE title = 'vitest join'`).run();
  });

  it("keeps who filed each category, and a person's over the app's own on a purchase both billed", () => {
    const [older, newer] = twoAccounts();
    const planFlow = (id: number) => (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE account_id = ?`).get(id) as { flow_id: number }).flow_id;
    const lineFlow = insertLine(newer, "VITEST JOIN SHOP");
    const [a, b] = db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 2`).pluck().all() as [number, number];
    const file = db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id, set_by) VALUES (?, ?, ?, ?)`);
    file.run(lineFlow, newer, a, "automatic");
    file.run(planFlow(older), older, a, "automatic");
    file.run(planFlow(newer), newer, b, "person");
    joinCardAccounts(older, newer);
    const filed = (flow: number) => db.prepare(`SELECT account_id, category_id, set_by FROM flow_categories WHERE flow_id = ?`).all(flow);
    expect(filed(lineFlow)).toEqual([{ account_id: older, category_id: a, set_by: "automatic" }]);
    expect(filed(planFlow(older))).toEqual([{ account_id: older, category_id: b, set_by: "person" }]);
  });

  it("moves a payment with what names it: its row in the term deposit tables, and what a link takes of its debit", () => {
    const [older, newer] = twoAccounts();
    const checking = checkingAccountId();
    const payment = insertMovement({ fromAccountId: checking, toAccountId: newer, amount: 5000, currency: "clp", occurredOn: "2025-05-30", note: "vitest join", evidence: APP_EVIDENCE });
    const debit = insertMovement({ accountId: checking, amount: -9000, currency: "clp", occurredOn: "2025-05-30", note: "vitest join", evidence: APP_EVIDENCE });
    const credit = insertMovement({ accountId: newer, amount: 1, currency: "clp", occurredOn: "2025-05-31", note: "vitest join", evidence: APP_EVIDENCE });
    db.prepare(`INSERT INTO term_deposit_movements (movement_id, bank, deposit_number, part) VALUES (?, 'vitest', '1', 'principal')`).run(credit);
    db.prepare(`INSERT INTO term_deposit_differences (transfer_movement_id, row_movement_id) VALUES (?, ?)`).run(payment, credit);
    const flowOf = (id: number) => db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).pluck().get(id) as number;
    // One debit linked by a person to money on each account.
    const older1 = insertMovement({ accountId: older, amount: 1, currency: "clp", occurredOn: "2025-02-25", note: "vitest join", evidence: APP_EVIDENCE });
    const link = db.prepare(`INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source) VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`);
    link.run(flowOf(debit), flowOf(credit), newer, 4000);
    link.run(flowOf(debit), flowOf(older1), older, 3000);
    const room = (paymentClp: number) => debitCanFund({ flowId: flowOf(debit), portion: "all", pieceSeq: 0, counterpartFlowId: flowOf(payment), paymentClp });
    expect([room(2000), room(2001)]).toEqual([true, false]);
    joinCardAccounts(older, newer);
    expect([room(2000), room(2001)]).toEqual([true, false]);
    expect(db.prepare(`SELECT account_id, payment_clp, link_source FROM flow_links WHERE flow_id = ? ORDER BY payment_clp`).all(flowOf(debit))).toEqual([
      { account_id: older, payment_clp: 3000, link_source: "manual" },
      { account_id: older, payment_clp: 4000, link_source: "manual" },
    ]);
    expect(db.prepare(`SELECT from_account_id, to_account_id FROM movements WHERE id = ?`).get(payment)).toEqual({ from_account_id: checking, to_account_id: older });
    expect(db.prepare(`SELECT account_id FROM movements WHERE id = ?`).get(credit)).toEqual({ account_id: older });
    expect(db.prepare(`SELECT movement_id FROM term_deposit_movements WHERE bank = 'vitest'`).all()).toEqual([{ movement_id: credit }]);
    expect(db.prepare(`SELECT row_movement_id FROM term_deposit_differences WHERE transfer_movement_id = ?`).get(payment)).toEqual({ row_movement_id: credit });
  });

  it("refuses two accounts with a transfer between them", () => {
    const [older, newer] = twoAccounts();
    insertMovement({ fromAccountId: older, toAccountId: newer, amount: 100, currency: "clp", occurredOn: "2025-05-30", note: "vitest join", evidence: APP_EVIDENCE });
    expect(() => joinCardAccounts(older, newer)).toThrow(/is a transfer between accounts/);
    expect(idOf(NEWER)).toBe(newer);
  });

  it("knows every column that names an account", () => {
    const unkeyed = db
      .prepare(
        `SELECT m.name AS "table", c.name AS "column" FROM sqlite_master m, pragma_table_info(m.name) c
         WHERE m.type = 'table' AND c.name LIKE '%account_id' AND c.name NOT LIKE '%expense_account_id'
           AND m.name NOT IN ('mark_input_changes', 'credit_card_cupos')
           AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f WHERE f."from" = c.name) ORDER BY 1, 2`
      )
      .all();
    expect(unkeyed).toEqual(ACCOUNT_COLUMNS_WITHOUT_KEY);
  });
});

describe("a person's answer", () => {
  it("joins the two cards the open condition asks about, once", () => {
    const [older] = twoAccounts();
    expect(() => confirmOneCard(OLDER, NEWER)).toThrow(/no open question/);
    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");
    const asked = () => withCardSplitQuestions(appMessagesAttention()).open.find((c) => c.message.condition_key === KEY);
    expect(asked()?.card_split_question).toEqual({ older_last4: OLDER, newer_last4: NEWER });
    expect(confirmOneCard(OLDER, NEWER)).toEqual({ account_id: older });
    expect(asked()).toBeUndefined();
    expect(resolveAppMessages(KEY)).toBe(0);
    // The next import finds every statement on the one account.
    expect(importAll([FEBRUARY, MAY]).split_cards).toBeUndefined();
    expect(idOf(NEWER)).toBe(older);
  });
});

describe("liderMasterAccountId with two accounts", () => {
  it("takes the one billing that day, and none for a day between them or when both bill", () => {
    db.exec("BEGIN");
    try {
      db.prepare(`UPDATE credit_card_account_config SET issuer = 'santander' WHERE issuer = 'bci'`).run();
      importCardStatements([bill(NEWER, "22/04/2025", "22/05/2025", 4, "bci_lider_operaciones")]);
      importCardStatements([bill(OLDER, "22/01/2025", "22/02/2025", 1, "bci_lider_operaciones")]);
      clearAggregationCache();
      expect(["2025-02-10", "2025-03-15", "2025-06-01"].map(liderMasterAccountId)).toEqual([idOf(OLDER), null, idOf(NEWER)]);
      db.prepare(`UPDATE cc_statements SET period_from = '01/02/2025' WHERE account_id = ?`).run(idOf(NEWER));
      clearAggregationCache();
      expect(liderMasterAccountId("2025-06-01")).toBeNull();
    } finally {
      db.exec("ROLLBACK");
      clearAggregationCache();
    }
  });
});
