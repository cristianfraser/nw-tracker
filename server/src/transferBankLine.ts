/**
 * The bank document that lists a transfer, stated on its evidence. A transfer the bank listed first and a
 * mail made one keeps the line it was written from (`promoteSingleLegToTransfer`, `kept`); one a mail wrote
 * first takes the line when a document lists it ({@link stateBankLineOnTransfer}); one made of two rows
 * takes the line of the row that has one. So its evidence is the same whichever document came first, and the
 * mails that state it stay in their own tables.
 */
import type { Database } from "better-sqlite3";
import { stateMovementEvidence } from "./flows/movementEvidence.js";
import { bankListingEvidence, recordBankListingFacts, type BankLine } from "./movementListingFacts.js";

/** The listed amount of a transfer's line is signed for its own account: that is what says which end the bank listed. */
export function signListedAmount(movementId: number, side: "from" | "to", dbHandle: Database): void {
  dbHandle
    .prepare(
      `UPDATE flow_evidence SET stated_amount_minor = CASE WHEN ? = 'from' THEN -ABS(stated_amount_minor) ELSE ABS(stated_amount_minor) END
       WHERE source_table = 'movements' AND source_row_id = ? AND source_kind IN ('cartola', 'daily_listing')`
    )
    .run(side, movementId);
}

/** Records of transfers a mail wrote: what a bank line says of one of these is what its row says too. */
const MAIL_WRITTEN_SQL = [
  "santander_synthetic_cc_payment_transfers",
  "fintual_synthetic_retiro_transfers",
  "transfer_notice_movements",
  "broker_deposit_mail_claims",
  "broker_transfer_lines",
]
  .map((t) => `SELECT 1 FROM ${t} WHERE movement_id = @id`)
  .concat(`SELECT 1 FROM incoming_wire_bookings WHERE transfer_movement_id = @id`)
  .join(" UNION ALL ");

const lineRank = (kind: string, isFrom: boolean) => (kind === "cartola" ? 2 : 0) + (isFrom ? 1 : 0);

type StatedTransfer = { from_account_id: number | null; to_account_id: number | null; kind: string; own: number | null; from_minor: number; from_currency: string; to_minor: number; to_currency: string };

/**
 * States on transfer `transferId` the line account `accountId`'s bank document lists it by, as the row
 * would say it had the bank's line been on file before the mail. Of several documents the one that stays is
 * the same whatever came first: a cartola before a daily listing, then the account the money left. A
 * transfer a person entered keeps its own words.
 */
export function stateBankLineOnTransfer(transferId: number, accountId: number, line: BankLine, dbHandle: Database): void {
  const t = dbHandle
    .prepare(
      `SELECT m.from_account_id, m.to_account_id, e.source_kind AS kind, IIF(e.stated_amount_minor < 0, m.from_account_id, m.to_account_id) AS own,
              m.amount_minor AS from_minor, m.currency AS from_currency, COALESCE(m.counter_amount_minor, m.amount_minor) AS to_minor, COALESCE(m.counter_currency, m.currency) AS to_currency
       FROM movements m JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id WHERE m.id = ? AND m.account_id IS NULL`
    )
    .get(transferId) as StatedTransfer | undefined;
  if (t === undefined) return;
  if (accountId !== t.from_account_id && accountId !== t.to_account_id) throw new Error(`transfer ${transferId}: account ${accountId}'s bank lists no leg of it`);
  const evidence = bankListingEvidence(line);
  const listed = t.kind === "cartola" || t.kind === "daily_listing";
  if (listed ? lineRank(evidence.kind, accountId === t.from_account_id) < lineRank(t.kind, t.own === t.from_account_id) : dbHandle.prepare(`${MAIL_WRITTEN_SQL} LIMIT 1`).get({ id: transferId }) === undefined) return;
  writeBankLineOnTransfer(transferId, accountId === t.from_account_id ? "from" : "to", line, dbHandle);
}

/** States the line of one end of a transfer on it. */
function writeBankLineOnTransfer(transferId: number, side: "from" | "to", line: BankLine, dbHandle: Database): void {
  stateMovementEvidence(transferId, bankListingEvidence(line), dbHandle);
  dbHandle
    .prepare(
      `UPDATE flow_evidence SET (stated_amount_minor, stated_currency) =
         (SELECT ${side === "from" ? "-amount_minor, currency" : "COALESCE(counter_amount_minor, amount_minor), COALESCE(counter_currency, currency)"} FROM movements WHERE id = source_row_id)
       WHERE source_table = 'movements' AND source_row_id = ?`
    )
    .run(transferId);
  recordBankListingFacts(transferId, line.listed, dbHandle, { restoring: true });
}

/** States on a transfer made of two rows the line of the one a bank document wrote; of two, the one {@link stateBankLineOnTransfer} would keep. */
export function stateBankLineOfRows(transferId: number, rows: { from: BankLine | null; to: BankLine | null }, dbHandle: Database): void {
  const [best] = (["from", "to"] as const)
    .flatMap((side) => (rows[side] == null ? [] : [{ side, line: rows[side] }]))
    .sort((a, b) => lineRank(bankListingEvidence(b.line).kind, b.side === "from") - lineRank(bankListingEvidence(a.line).kind, a.side === "from"));
  if (best != null) writeBankLineOnTransfer(transferId, best.side, best.line, dbHandle);
}
