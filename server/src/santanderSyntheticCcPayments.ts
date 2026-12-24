/**
 * Synthetic Santander card-payment transfers — structured provenance + bank-confirmation state.
 *
 * A payment receipt mail («Pago Deuda Nacional TCR», «Comprobante Pago (abono) de la deuda
 * facturada en dolares») carries the exact pesos that left checking, the payment date, the card
 * and — for the dollar abono — the USD amount, so `santanderCcPaymentReceipts` writes the
 * checking → card `pago_tarjeta` transfer from the mail alone when the bank feed has not
 * delivered the checking debit yet (the daily «últimos movimientos» xlsx only arrives with the
 * nightly bank session). Each synthesis is recorded here; when the bank's own listing of the
 * debit shows up, the checking importers skip it as `superseded_by_transfer`
 * (`findMatchingInternalTransferLegId`) and stamp the confirmation — the skip inserts nothing,
 * so the stamp is the only trace that the bank really moved the money. A row still unconfirmed is
 * overdue only once the paying account's own bank documents answer for the whole posting window
 * (`bankDataCoverage.ts`): the receipt's debit is then known not to be there. Until they do (no daily
 * listing, a cartola not mailed yet or refused) it is merely unconfirmed.
 *
 * Until a bank document confirms it, the transfer is the app's knowledge and not the bank's: it counts
 * in the account's balance from its payment day, and in nothing that is held to a bank document
 * ({@link bankListedSql}), because nobody knows yet which day the bank files it on. A payment made
 * on a cartola's closing day is posted in the next cartola; counted on its payment day it would put
 * the ledger off both.
 *
 * Twin of `fintualSyntheticRetiros.ts`, and a leaf module for the same reason: the checking
 * importers depend on it without a cycle.
 */
import { minorAmountSql } from "./moneySql.js";
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import {
  syntheticRetiroConfirmationDeadlineYmd,
  type SyntheticRetiroConfirmSource,
} from "./fintualSyntheticRetiros.js";

export type SyntheticCcPaymentConfirmSource = SyntheticRetiroConfirmSource;

/**
 * SQL condition on movement `alias`: the bank's documents may hold it. False only for a payment
 * written from its receipt that no bank document has confirmed yet. Every sum compared with a bank
 * document's printed balance carries it (`checkingCartolaBalances.ts`).
 */
export function bankListedSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM santander_synthetic_cc_payment_transfers unconfirmed
                      WHERE unconfirmed.movement_id = ${alias}.id AND unconfirmed.confirmed_on IS NULL)`;
}

export function recordSyntheticCcPaymentTransfer(
  movementId: number,
  messageId: string,
  amountClp: number,
  paidOnYmd: string,
  dbHandle: Database = db
): void {
  dbHandle
    .prepare(
      `INSERT INTO santander_synthetic_cc_payment_transfers (movement_id, message_id, amount_clp_minor, paid_on)
       VALUES (?, ?, ?, ?)`
    )
    .run(movementId, messageId, toMinorIn(amountClp, HOME_CURRENCY), paidOnYmd);
}

/** The transfer an earlier run synthesized from this exact receipt, if any. */
export function syntheticCcPaymentMovementIdForMessageId(
  messageId: string,
  dbHandle: Database = db
): number | null {
  const row = dbHandle
    .prepare(`SELECT movement_id FROM santander_synthetic_cc_payment_transfers WHERE message_id = ?`)
    .get(messageId) as { movement_id: number } | undefined;
  return row?.movement_id ?? null;
}

/**
 * Stamp a synthesized card payment as confirmed by a bank feed. Called by the checking importers
 * on every `superseded_by_transfer` skip — a no-op for every other transfer leg, and an
 * already-confirmed row keeps its first stamp.
 */
export function confirmSyntheticCcPaymentForTransferLeg(
  transferLegId: number,
  bankDateYmd: string,
  source: SyntheticCcPaymentConfirmSource,
  dbHandle: Database = db
): void {
  dbHandle
    .prepare(
      `UPDATE santander_synthetic_cc_payment_transfers
       SET confirmed_on = ?, confirmed_source = ?
       WHERE movement_id = ? AND confirmed_on IS NULL`
    )
    .run(bankDateYmd, source, transferLegId);
}

export type OverdueSyntheticCcPayment = {
  movement_id: number;
  message_id: string;
  amount_clp: number;
  paid_on: string;
  /** The account the receipt says paid. */
  paid_from_account: string;
  /** Null only if the deadline walk failed — treated as overdue rather than hidden. */
  deadline: string | null;
};

/**
 * Synthesized payments past the posting deadline whose debit is in none of the paying account's bank
 * documents, although those cover every day it could have posted on.
 */
export function listOverdueUnconfirmedSyntheticCcPayments(
  todayYmd: string,
  dbHandle: Database = db
): OverdueSyntheticCcPayment[] {
  const rows = dbHandle
    .prepare(
      `SELECT s.movement_id, s.message_id, ${minorAmountSql("s.amount_clp_minor", "'clp'")} AS amount_clp, s.paid_on,
              a.id AS paid_from_account_id, a.name AS paid_from_account
       FROM santander_synthetic_cc_payment_transfers s
       JOIN movements m ON m.id = s.movement_id
       LEFT JOIN accounts a ON a.id = m.from_account_id
       WHERE s.confirmed_on IS NULL
       ORDER BY s.paid_on, s.movement_id`
    )
    .all() as (Omit<OverdueSyntheticCcPayment, "deadline" | "paid_from_account"> & {
    paid_from_account_id: number | null;
    paid_from_account: string | null;
  })[];
  return rows.flatMap(({ paid_from_account_id, paid_from_account, ...r }) => {
    if (paid_from_account_id == null || paid_from_account == null) {
      throw new Error(`synthesized card payment ${r.movement_id} has no paying account: it is a transfer by construction`);
    }
    const deadline = syntheticRetiroConfirmationDeadlineYmd(r.paid_on);
    const overdue = deadline == null || (todayYmd > deadline && bankDocumentsCover(paid_from_account_id, r.paid_on, deadline, dbHandle));
    return overdue ? [{ ...r, paid_from_account, deadline }] : [];
  });
}
