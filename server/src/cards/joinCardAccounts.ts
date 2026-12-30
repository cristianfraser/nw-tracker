/**
 * Two card accounts that turn out to be one card become one: a plastic got an account of its own while the
 * statement that says which card it replaced was not on file (`newPlastics.ts`), and then a document
 * proved it, or a person said so. Everything filed on the newer account goes to the one of the older plastic,
 * the account a card imported whole has, and the newer account goes.
 *
 * What the two accounts derived (anchors, monthly figures, inferred cuotas) is worked out again from the
 * rows joined, and the statements' fingerprints are dropped, so the next import restates every statement of
 * the card: the ledger ends as the one a full import writes. Rows keep their ids, so what a person filed on
 * a line or a plan stays on it.
 *
 * Whatever has no place on the joined card (statements of both for one time, two rows one card can have once)
 * throws and nothing is written. Every column that names an account is moved, read from the schema.
 */
import { cardClosedContradictedKey } from "./cardClosedByHand.js";
import { cardPaymentTieKey } from "./cardPaymentTies.js";
import { cardRelistTieKey } from "./renamedRelistings.js";
import Database from "better-sqlite3";
import { INGEST_NOTICE_KEY_PREFIX, ingestNoticeConditionKey, ingestNoticeSubjectOfKey, parseDdMmYyToIso } from "nw-tracker-contracts";
import { openAppMessageKeys, resolveAppMessages } from "../appMessages.js";
import { backfillMissingInstallmentPaymentsForPlans } from "../ccInstallmentPaymentBackfill.js";
import { associatedCardLast4sForMaster, resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { ccIssuerBySlug } from "../ccIssuers.js";
import { ccIssuerSlugForMasterAccount } from "../ccIssuerForAccount.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { db } from "../db.js";
import { buildExpenseKey, parseExpenseKey, type ExpenseKey } from "../expenseKeys.js";
import { mergeFlowInto } from "../flows/flowIdentity.js";
import { minorAmountSql } from "../moneySql.js";
import { repointMovementAccount } from "../movementWrites.js";
import { historyGapsConditionKey } from "../historyGapCondition.js";
import { seedLiabilitiesTree } from "../seedLiabilitiesTree.js";
import { noteCardLineFinancingLinks, withCardLineSession } from "./lineWriteSession.js";
import { installmentPurchaseLedgerDedupeKey } from "./purchases.js";

/** The statements of two accounts say they are two cards. */
export class CardAccountsNotOneError extends Error {}

/** Columns that name an account with no foreign key. */
export const ACCOUNT_COLUMNS_WITHOUT_KEY = [
  { table: "cc_facturado_financing_links", column: "financed_account_id" },
  { table: "flow_links", column: "account_id" },
  { table: "movement_mirror_merge_links", column: "account_id" },
] as const;

/** Tables of a card's place in the app, or that this module writes itself: they do not move. */
const NOT_MOVED = new Set([
  "card_replacements",
  "credit_card_account_config",
  "liability_group_items",
  "portfolio_group_items",
  "late_document_notifications",
  "movements",
]);

/** Every column that names an account and moves with a card. */
function accountColumns(): { table: string; column: string }[] {
  const keyed = db
    .prepare(
      `SELECT m.name AS "table", f."from" AS "column" FROM sqlite_master m, pragma_foreign_key_list(m.name) f
       WHERE m.type = 'table' AND f."table" = 'accounts' ORDER BY 1, 2`
    )
    .all() as { table: string; column: string }[];
  return [...keyed, ...ACCOUNT_COLUMNS_WITHOUT_KEY].filter((c) => !NOT_MOVED.has(c.table));
}

/** The close of the account's oldest statement (never an open bucket's); null with none. */
function firstClose(accountId: number): string | null {
  const row = db
    .prepare(
      `SELECT MIN(substr(statement_date, 7, 4) || '-' || substr(statement_date, 4, 2) || '-' || substr(statement_date, 1, 2)) AS close
       FROM cc_statements WHERE account_id = ? AND source_kind NOT LIKE 'listing%'`
    )
    .get(accountId) as { close: string | null };
  return row.close;
}

/** The two accounts, the one of the older plastic first. */
function byAge(a: number, b: number): [number, number] {
  const [x, y] = [firstClose(a) ?? "9999", firstClose(b) ?? "9999"];
  return x < y || (x === y && a < b) ? [a, b] : [b, a];
}

/** What each statement of the account covers; one that states no first day is taken as its close alone. */
function billedPeriods(accountId: number): { currency: string; from: string; close: string }[] {
  const rows = db
    .prepare(`SELECT currency, statement_date, period_from FROM cc_statements WHERE account_id = ? AND source_kind NOT LIKE 'listing%'`)
    .all(accountId) as { currency: string; statement_date: string; period_from: string | null }[];
  return rows.map((r) => {
    const close = parseDdMmYyToIso(r.statement_date);
    if (!close) throw new Error(`card account ${accountId}: statement date «${r.statement_date}» is not a date`);
    return { currency: r.currency, from: parseDdMmYyToIso(r.period_from ?? "") ?? close, close };
  });
}

function assertCanBeOneCard(kept: number, gone: number): void {
  const [a, b] = [ccIssuerSlugForMasterAccount(kept), ccIssuerSlugForMasterAccount(gone)];
  if (a !== b) throw new CardAccountsNotOneError(`card accounts ${kept} and ${gone} are of two issuers (${a}, ${b})`);
  for (const x of billedPeriods(kept)) {
    const y = billedPeriods(gone).find((o) => o.currency === x.currency && (o.close === x.close || (o.from < x.close && x.from < o.close)));
    if (y) throw new CardAccountsNotOneError(`card accounts ${kept} and ${gone} both billed at once (statements closed ${x.close} and ${y.close}): they are two cards`);
  }
}

/**
 * The figures derived from the rows of both accounts: the join's own write works them out again, and the bank's
 * cupo is compared afresh. The conditions that name an account by its id end too, those a person closed included: the
 * account that goes would leave them standing for good, and the next checks raise what still holds of the other.
 */
function dropDerived(accountId: number): void {
  db.prepare(`DELETE FROM bank_difference_notices WHERE account_id = ?`).run(accountId);
  const ofAccount = [
    ...["bank-cupo", "card-history", "card-parts", "late-document"].map((family) => `${family}:${accountId}:`),
    // A statement that prints no plastic is named by its account (`unverifiedStatementNoticeSubject`).
    `${ingestNoticeConditionKey("card-statement-unverified", `account${accountId}`)}-`,
  ];
  for (const prefix of ofAccount) {
    for (const key of [...openAppMessageKeys(prefix), ...acknowledgedConditionKeys(prefix)]) resolveAppMessages(key);
  }
  resolveAppMessages(cardPaymentTieKey(accountId));
  resolveAppMessages(cardRelistTieKey(accountId));
  resolveAppMessages(historyGapsConditionKey(accountId));
  resolveAppMessages(cardClosedContradictedKey(accountId));
  db.prepare(`DELETE FROM card_paid_in_full WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM card_statement_gaps WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM account_early_history WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM late_document_notifications WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM valuations WHERE account_id = ? AND as_of_date IN (SELECT as_of_date FROM cc_owed_anchors WHERE account_id = ?)`).run(accountId, accountId);
  db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
}

/** Ends each «two accounts for one card» notice, open or closed by hand, of two plastics that are on one account now. */
function endSplitNotices(): void {
  const prefix = `${INGEST_NOTICE_KEY_PREFIX}card-account-split:`;
  for (const key of [...openAppMessageKeys(prefix), ...acknowledgedConditionKeys(prefix)]) {
    const accounts = ingestNoticeSubjectOfKey(key)!.split("-").map(resolveMasterAccountIdForImportCardLast4);
    if (accounts.length === 2 && accounts[0] != null && accounts[0] === accounts[1]) resolveAppMessages(key);
  }
}

/** The newer card's limits and cycle are the ones in force; the plastic that names the account stays the first. */
function joinConfig(kept: number, gone: number): void {
  db.prepare(
    `UPDATE credit_card_account_config SET
       billing_cycle_start_day = n.billing_cycle_start_day, billing_cycle_end_day = n.billing_cycle_end_day,
       nav_retired = MIN(credit_card_account_config.nav_retired, n.nav_retired), superseded_target_last4 = NULL
     FROM (SELECT * FROM credit_card_account_config WHERE account_id = ?) n WHERE credit_card_account_config.account_id = ?`
  ).run(gone, kept);
  db.prepare(`DELETE FROM credit_card_cupos WHERE account_id = ? AND currency IN (SELECT currency FROM credit_card_cupos WHERE account_id = ?)`).run(kept, gone);
  db.prepare(`UPDATE credit_card_cupos SET account_id = ? WHERE account_id = ?`).run(kept, gone);
}

/** Two open buckets of one month and currency are one; the write's end drops the ones left empty. */
function joinOpenBuckets(kept: number, gone: number): void {
  const pairs = db
    .prepare(
      `SELECT g.id AS gone_id, g.statement_date, k.id AS kept_id FROM cc_statements g JOIN cc_statements k
         ON k.account_id = ? AND k.source_pdf = g.source_pdf AND k.card_group = g.card_group
       WHERE g.account_id = ? AND g.source_kind = 'listing_open'`
    )
    .all(kept, gone) as { gone_id: number; statement_date: string; kept_id: number }[];
  for (const p of pairs) {
    db.prepare(`UPDATE cc_statement_lines SET statement_id = ? WHERE statement_id = ?`).run(p.kept_id, p.gone_id);
    db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(p.gone_id);
    // A bucket is found by the day its cycle ends, and the newer card's cycle is the one in force.
    db.prepare(`UPDATE cc_statements SET statement_date = ? WHERE id = ?`).run(p.statement_date, p.kept_id);
  }
}

type StatementPlan = Parameters<typeof installmentPurchaseLedgerDedupeKey>[0] & { id: number; flow_id: number | null };

function statementPlans(accountId: number): Map<string, StatementPlan> {
  const rows = db
    .prepare(
      `SELECT id, flow_id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant, twin_index
       FROM cc_installment_purchases WHERE account_id = ? AND source = 'pdf' ORDER BY id`
    )
    .all(accountId) as StatementPlan[];
  return new Map(rows.map((p) => [installmentPurchaseLedgerDedupeKey(p), p]));
}

/** A purchase in cuotas both plastics billed is one plan: the older account's, with the cuotas printed on either. */
function joinPlans(kept: number, gone: number): number[] {
  const ofKept = statementPlans(kept);
  const joined: number[] = [];
  for (const [key, from] of statementPlans(gone)) {
    const into = ofKept.get(key);
    if (!into) continue;
    // Inferred cuotas are filled in again from the printed ones of both.
    db.prepare(`DELETE FROM cc_installment_payments WHERE purchase_id IN (?, ?) AND parser_row_id LIKE 'synthetic:%'`).run(from.id, into.id);
    for (const table of ["cc_installment_payments", "cc_plan_prepayments", "cc_feed_installment_plans"]) {
      db.prepare(`UPDATE ${table} SET purchase_id = ? WHERE purchase_id = ?`).run(into.id, from.id);
    }
    if (from.flow_id != null) {
      // Where both are filed the older plan's stays, but never what the app filed by itself over what a person did.
      db.prepare(
        `DELETE FROM flow_categories WHERE flow_id = ? AND set_by = 'automatic' AND EXISTS (SELECT 1 FROM flow_categories n
           WHERE n.flow_id = ? AND n.portion = flow_categories.portion AND n.piece_seq = flow_categories.piece_seq AND n.set_by = 'person')`
      ).run(into.flow_id, from.flow_id);
      if (into.flow_id != null) mergeFlowInto(from.flow_id, into.flow_id, "to");
      else db.prepare(`UPDATE cc_installment_purchases SET flow_id = ? WHERE id = ?`).run(from.flow_id, into.id);
      db.prepare(`UPDATE cc_installment_purchases SET flow_id = NULL WHERE id = ?`).run(from.id);
    }
    db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(from.id);
    joined.push(into.id);
  }
  return joined;
}

/** `key` with the account it names, when that is `gone`, replaced; null when it names another or none. */
function keyOnAccount(key: string, kept: number, gone: number): string | null {
  const parsed = parseExpenseKey(key);
  if (!parsed) return null;
  const base: ExpenseKey = parsed.kind === "split" ? parsed.base : parsed;
  if (!("accountId" in base) || base.accountId !== gone) return null;
  const moved: ExpenseKey = { ...base, accountId: kept };
  return buildExpenseKey(parsed.kind === "split" ? { ...parsed, base: moved } : moved);
}

function rekeyFlows(column: "legacy_key" | "retired_key", kept: number, gone: number): void {
  const rows = db.prepare(`SELECT id, ${column} AS key FROM flows WHERE ${column} LIKE '%:' || ? || ':%'`).all(gone) as { id: number; key: string }[];
  const update = db.prepare(`UPDATE flows SET ${column} = ? WHERE id = ?`);
  for (const r of rows) {
    const key = keyOnAccount(r.key, kept, gone);
    if (key != null) update.run(key, r.id);
  }
}

/** An account still named after a plastic takes the newer account's name; a name given by hand stays. */
function joinName(kept: number, gone: number): void {
  const brand = ccIssuerBySlug(ccIssuerSlugForMasterAccount(kept))?.display_brand;
  const nameOf = (id: number) => (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string }).name;
  if (associatedCardLast4sForMaster(kept).some((last4) => nameOf(kept) === `${brand} ·${last4}`)) {
    db.prepare(`UPDATE accounts SET name = ? WHERE id = ?`).run(nameOf(gone), kept);
  }
}

/** Joins two accounts of one card into the older plastic's, which it returns; throws, writing nothing, when they cannot be one card. */
export function joinCardAccounts(a: number, b: number): number {
  try {
    return db.transaction(() => join(a, b))();
  } catch (e) {
    if (!(e instanceof Database.SqliteError) || !e.code.startsWith("SQLITE_CONSTRAINT")) throw e;
    throw new CardAccountsNotOneError(`card accounts ${a} and ${b} both hold a record one card has once (${e.message})`);
  }
}

function join(a: number, b: number): number {
  if (a === b) throw new Error(`card account ${a} cannot be joined with itself`);
  const [kept, gone] = byAge(a, b);
  assertCanBeOneCard(kept, gone);
  withCardLineSession(kept, `join of card account ${gone}`, () => {
    noteCardLineFinancingLinks(kept);
    joinName(kept, gone);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(gone);
    for (const id of [kept, gone]) dropDerived(id);
    // The older plastic's closing is not the card's: it went on as the newer one, whose own mark moves.
    db.prepare(`DELETE FROM card_closed_marks WHERE account_id = ?`).run(kept);
    joinConfig(kept, gone);
    joinOpenBuckets(kept, gone);
    const plans = joinPlans(kept, gone);
    // One close a month: the newer account's is the one the bank's listing of the card goes on with.
    db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ? AND billing_month IN (SELECT billing_month FROM cc_feed_billing_closes WHERE account_id = ?)`).run(kept, gone);
    // One bank reading lists both plastics: the newer one's figure is the card's.
    db.prepare(
      `DELETE FROM cc_bank_cupo_snapshots WHERE account_id = ? AND EXISTS (SELECT 1 FROM cc_bank_cupo_snapshots n
         WHERE n.account_id = ? AND n.capture_id = cc_bank_cupo_snapshots.capture_id AND n.currency = cc_bank_cupo_snapshots.currency)`
    ).run(kept, gone);
    // The place a person gave the newer account in a group, unless the older one is there already.
    db.prepare(`UPDATE OR IGNORE portfolio_group_items SET account_id = ? WHERE account_id = ?`).run(kept, gone);
    // What was asked or answered about the newer account and a third one holds for the joined card; about these two, nothing.
    for (const column of ["older_account_id", "newer_account_id"]) {
      db.prepare(`UPDATE OR IGNORE card_replacements SET ${column} = ? WHERE ${column} = ?`).run(kept, gone);
    }
    // One bank reading lists both plastics.
    db.prepare(`UPDATE OR IGNORE card_listing_reads SET account_id = ? WHERE account_id = ?`).run(kept, gone);
    db.prepare(`DELETE FROM card_listing_reads WHERE account_id = ?`).run(gone);
    db.prepare(`DELETE FROM card_replacements WHERE older_account_id = newer_account_id`).run();
    repointMovementAccount(gone, kept);
    for (const { table, column } of accountColumns()) {
      db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(kept, gone);
    }
    for (const column of ["legacy_key", "retired_key"] as const) rekeyFlows(column, kept, gone);
    backfillMissingInstallmentPaymentsForPlans(plans);
    db.prepare(`UPDATE cc_statements SET import_fingerprint = NULL WHERE account_id = ?`).run(kept);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(gone);
    endSplitNotices();
  });
  seedLiabilitiesTree();
  return kept;
}
