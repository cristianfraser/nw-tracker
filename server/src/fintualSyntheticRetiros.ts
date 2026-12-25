/**
 * Synthetic Fintual retiro transfers — structured provenance + bank-confirmation state.
 *
 * A «Pagamos tu retiro» e-mail carries exact amount, payment date, goal AND cuota count, so
 * `fintualEmailImport` writes the goal → checking transfer from the mail alone when the bank
 * credit has not been imported yet (the daily «últimos movimientos» xlsx only arrives with the
 * nightly daily bank session). Each synthesis is recorded here; when the bank's own listing of
 * the credit shows up, the checking importers skip it as `superseded_by_transfer`
 * (`findMatchingInternalTransferLegId`) and stamp the confirmation — the skip inserts nothing,
 * so the stamp is the only trace that the bank really paid. A row still unconfirmed is overdue only
 * once the destination account's own bank documents answer for the whole posting window
 * (`bankDataCoverage.ts`): the promised wire is then known not to be there, and without the alert
 * the phantom credit would stand in the account's balance. Until they do (no daily listing, a
 * cartola not mailed yet or refused) it is merely unconfirmed, as a card payment written from its
 * receipt is (`santanderSyntheticCcPayments.ts`), and like it is in no sum held to a bank document
 * (`bankListedMovements.ts`).
 *
 * Deliberately a leaf module (db + calendar helpers only) so the checking importers can depend
 * on it without a cycle — same rule as ccStatementFingerprint.ts.
 */
import { minorAmountSql } from "./moneySql.js";
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { nextChileBankDayYmd } from "./marketHolidays.js";

export type SyntheticRetiroConfirmSource = "ultimos_xlsx" | "cartola";

/**
 * Business days the bank listing may lag the mail's payment date before it counts as missing:
 * the wire posts same-day or next business day (14:00 cutoff) and the nightly xlsx import
 * lands it that same evening — the extra day absorbs a slept-through nightly run.
 */
export const SYNTHETIC_RETIRO_CONFIRM_GRACE_BUSINESS_DAYS = 2;

export function recordSyntheticRetiroTransfer(
  movementId: number,
  messageId: string,
  amountClp: number,
  paidOnYmd: string,
  dbHandle: Database = db
): void {
  dbHandle
    .prepare(
      `INSERT INTO fintual_synthetic_retiro_transfers (movement_id, message_id, amount_clp_minor, paid_on)
       VALUES (?, ?, ?, ?)`
    )
    .run(movementId, messageId, toMinorIn(amountClp, HOME_CURRENCY), paidOnYmd);
}

/**
 * The transfer an earlier run synthesized from this exact mail, if any — the e-mail importer
 * checks it before anything else so a re-read of the same Message-ID can never reach the
 * UNIQUE insert (which would abort the whole batch transaction).
 */
export function syntheticRetiroMovementIdForMessageId(
  messageId: string,
  dbHandle: Database = db
): number | null {
  const row = dbHandle
    .prepare(`SELECT movement_id FROM fintual_synthetic_retiro_transfers WHERE message_id = ?`)
    .get(messageId) as { movement_id: number } | undefined;
  return row?.movement_id ?? null;
}

/**
 * Stamp a synthesized retiro as confirmed by a bank feed. Called by the checking importers on
 * every `superseded_by_transfer` skip — a no-op for ordinary manual transfer legs (the usual
 * case for that skip), and an already-confirmed row keeps its first stamp.
 */
export function confirmSyntheticRetiroForTransferLeg(
  transferLegId: number,
  bankDateYmd: string,
  source: SyntheticRetiroConfirmSource,
  dbHandle: Database = db
): void {
  dbHandle
    .prepare(
      `UPDATE fintual_synthetic_retiro_transfers
       SET confirmed_on = ?, confirmed_source = ?
       WHERE movement_id = ? AND confirmed_on IS NULL`
    )
    .run(bankDateYmd, source, transferLegId);
}

/** Last day a bank listing is still on time: `paid_on` + the grace business days. */
export function syntheticRetiroConfirmationDeadlineYmd(paidOnYmd: string): string | null {
  let cur: string | null = paidOnYmd;
  for (let i = 0; i < SYNTHETIC_RETIRO_CONFIRM_GRACE_BUSINESS_DAYS; i++) {
    cur = nextChileBankDayYmd(cur);
    if (cur == null) return null;
  }
  return cur;
}

export type OverdueSyntheticRetiro = {
  movement_id: number;
  message_id: string;
  amount_clp: number;
  paid_on: string;
  /** Null only if the deadline walk failed — treated as overdue rather than hidden. */
  deadline: string | null;
};

/**
 * Synthesized retiros past the posting deadline whose credit is in none of the destination account's
 * bank documents, although those cover every day it could have posted on.
 */
export function listOverdueUnconfirmedSyntheticRetiros(todayYmd: string, dbHandle: Database = db): OverdueSyntheticRetiro[] {
  return listUnconfirmedSyntheticRetiros(todayYmd, dbHandle).flatMap(({ overdue, ...r }) => (overdue ? [r] : []));
}

/** Every synthesized retiro no bank document has confirmed, and whether it is overdue. */
export function listUnconfirmedSyntheticRetiros(todayYmd: string, dbHandle: Database = db): (OverdueSyntheticRetiro & { overdue: boolean })[] {
  const rows = dbHandle
    .prepare(
      `SELECT s.movement_id, s.message_id, ${minorAmountSql("s.amount_clp_minor", "'clp'")} AS amount_clp, s.paid_on, m.to_account_id
       FROM fintual_synthetic_retiro_transfers s
       JOIN movements m ON m.id = s.movement_id
       WHERE s.confirmed_on IS NULL
       ORDER BY s.paid_on, s.movement_id`
    )
    .all() as (Omit<OverdueSyntheticRetiro, "deadline"> & { to_account_id: number | null })[];
  return rows.map(({ to_account_id, ...r }) => {
    if (to_account_id == null) throw new Error(`synthesized retiro ${r.movement_id} has no destination account: it is a transfer by construction`);
    const deadline = syntheticRetiroConfirmationDeadlineYmd(r.paid_on);
    const overdue = deadline == null || (todayYmd > deadline && bankDocumentsCover(to_account_id, r.paid_on, deadline, dbHandle));
    return { ...r, deadline, overdue };
  });
}
