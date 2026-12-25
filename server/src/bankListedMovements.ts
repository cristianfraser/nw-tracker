/**
 * Which movements a bank document may already hold.
 *
 * A movement written from a mail before the bank lists it (a card payment from its receipt, a
 * Fintual withdrawal from its «pagamos tu retiro», a broker's deposit from its mail, a transfer from its notice) is the app's
 * knowledge and not yet the bank's: nobody knows which day the bank will file it on. It counts in
 * the account's shown balance from the day the mail states, and in no sum compared with a bank
 * document's printed balance until a bank document confirms it. Money mailed on a cartola's closing
 * day is posted in the next cartola; counted on the mail's day it would put the ledger off both.
 *
 * One that the bank never lists is found by its overdue check, which asks whether the account's
 * documents cover its posting window (`bankDataCoverage.ts`), not by a cartola that refuses.
 */

/** The records of movements written from mail, each with the day a bank document confirmed it. */
const MAIL_WRITTEN_MOVEMENT_TABLES = [
  "santander_synthetic_cc_payment_transfers",
  "fintual_synthetic_retiro_transfers",
  "transfer_notice_movements",
] as const;

/**
 * SQL condition on movement `alias`: it was written from mail and no bank document has confirmed it yet.
 */
export function mailUnconfirmedSql(alias: string): string {
  return [
    ...MAIL_WRITTEN_MOVEMENT_TABLES.map(
      (table) => `EXISTS (SELECT 1 FROM ${table} unconfirmed WHERE unconfirmed.movement_id = ${alias}.id AND unconfirmed.confirmed_on IS NULL)`
    ),
    // A broker's deposit from its mail (`brokerMailTransfers.ts`).
    `EXISTS (SELECT 1 FROM broker_deposit_mail_claims unconfirmed WHERE unconfirmed.movement_id = ${alias}.id AND unconfirmed.unlisted_mail_day IS NOT NULL)`,
  ].join(" OR ");
}

/**
 * SQL condition on movement `alias`: the bank's documents may hold it. False only for a movement
 * written from mail that no bank document has confirmed yet. Every sum compared with a bank
 * document's printed balance carries it (`checkingCartolaBalances.ts`).
 *
 * One that happened inside an open history gap counts (`bank_history_gap_movements`,
 * `bankHistoryGaps.ts`): the bank posted it on a day no document on file answers for, and the
 * balances printed on both sides of the gap already hold it.
 */
export function bankListedSql(alias: string): string {
  return `(NOT (${mailUnconfirmedSql(alias)}) OR EXISTS (SELECT 1 FROM bank_history_gap_movements in_gap WHERE in_gap.movement_id = ${alias}.id))`;
}
