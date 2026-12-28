/**
 * Movements written from a transfer mail, and their confirmation by a bank feed.
 *
 * A transfer is mailed the moment it is made — Banco de Chile mails the recipient of its clients'
 * transfers, Santander mails some incoming ones and a receipt for every payment the user makes to a
 * third party — while the checking account's own feed only arrives with the daily bank session. So
 * `applyBankTransferNotices` writes the movement from the mail (a credit in, a debit out), dated
 * the day the mail was sent, and records it here with its pesos signed for the account. When the
 * bank lists the same money, the checking importers keep the mail's row and skip the bank's
 * (`findTransferNoticeMovementForBankRow`, same shape as the transfer-leg skip), stamping the
 * bank's day as the movement's posting day and the bank's description for provenance. Until then
 * the movement is in no sum held to a bank document (`bankListedMovements.ts`). A movement
 * the account's bank documents cover through the grace and do not list is reported overdue
 * (`bankDataCoverage.ts`): the money never moved as the mail said, and without the alarm it would
 * stand in the account's balance.
 *
 * Deliberately a leaf module (db + calendar helpers only), so the checking importers can depend on
 * it without a cycle — same rule as fintualSyntheticRetiros.ts.
 */
import type { Database } from "better-sqlite3";
import { recordBankCounterpart } from "./bankCounterpart.js";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { db } from "./db.js";
import { nextChileBankDayYmd } from "./marketHolidays.js";
import { inStatedOrder } from "./movementStatedOrder.js";
import { postingWindowStartOf } from "./checkingTransferLegReconcile.js";
import { recordBankPosting } from "./movementBankPostings.js";

export type TransferNoticeMovementConfirmSource = "ultimos_xlsx" | "cartola";

/** Business days after the mail's day by which a bank feed must have listed the movement. */
export const TRANSFER_NOTICE_MOVEMENT_GRACE_BUSINESS_DAYS = 2;

/**
 * The mail-written movement a bank row of `accountId` dated `bankDateYmd` lists, if any: the same
 * signed pesos, either already confirmed on that exact bank day (the daily feed re-lists a row every night
 * until it ages out, and the cartola lists it again) or unconfirmed and mailed from the business
 * day before the bank day through the bank day itself (a transfer after the 14:00 cutoff, or on a
 * weekend, posts on the next business day; a bank never posts before the transfer was made).
 * Exact-day confirmations first, then the oldest mail. `consumed` keeps one import run from
 * giving one movement to two bank rows.
 */
export function findTransferNoticeMovementForBankRow(
  accountId: number,
  bankDateYmd: string,
  amountClpSigned: number,
  consumed: ReadonlySet<number>,
  dbHandle: Database = db
): number | null {
  if (!Number.isFinite(amountClpSigned) || amountClpSigned === 0) return null;
  const windowStart = postingWindowStartOf(bankDateYmd);
  return pickTransferNoticeMovementForBankRow(
    listTransferNoticeCandidates(accountId, dbHandle, Math.round(amountClpSigned)),
    bankDateYmd,
    windowStart,
    amountClpSigned,
    consumed
  );
}

/**
 * The account's mail-written movements as the bank-row matcher reads them (of one amount, when given). One a bank
 * document lists by itself is that bank's row by now, and is found as such.
 */
export function listTransferNoticeCandidates(accountId: number, dbHandle: Database = db, amount?: number): TransferNoticeCandidate[] {
  const rows = dbHandle
    .prepare(
      `SELECT c.movement_id AS id, c.movement_id, c.amount, c.confirmed_on, m.occurred_on
       FROM transfer_notice_movements c JOIN movements m ON m.id = c.movement_id
       JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
       WHERE c.account_id = ? AND NOT (m.account_id IS NOT NULL AND e.source_kind IN ('cartola', 'daily_listing')) ${amount != null ? "AND c.amount = ?" : ""}`
    )
    .all(...(amount != null ? [accountId, amount] : [accountId])) as (TransferNoticeCandidate & { id: number })[];
  return inStatedOrder(rows);
}

/** A mail-written movement on the account, as {@link pickTransferNoticeMovementForBankRow} reads it. */
export type TransferNoticeCandidate = { movement_id: number; amount: number; confirmed_on: string | null; occurred_on: string };

/**
 * {@link findTransferNoticeMovementForBankRow}'s rule over given rows (pure): the same amount; the
 * bank's day when already confirmed, else dated inside `[windowStart, bankDate]`; unconfirmed ones
 * last; then by day, then the first given (the loader gives each day `inStatedOrder`); not consumed.
 */
export function pickTransferNoticeMovementForBankRow(
  rows: readonly TransferNoticeCandidate[],
  bankDateYmd: string,
  windowStart: string,
  amountClpSigned: number,
  consumed: ReadonlySet<number>
): number | null {
  if (!Number.isFinite(amountClpSigned) || amountClpSigned === 0) return null;
  const amount = Math.round(amountClpSigned);
  const hit = rows
    .filter(
      (r) =>
        r.amount === amount &&
        (r.confirmed_on === bankDateYmd || (r.confirmed_on == null && r.occurred_on >= windowStart && r.occurred_on <= bankDateYmd))
    )
    .sort(
      (a, b) =>
        Number(a.confirmed_on == null) - Number(b.confirmed_on == null) ||
        (a.occurred_on === b.occurred_on ? 0 : a.occurred_on < b.occurred_on ? -1 : 1)
    )
    .find((r) => !consumed.has(r.movement_id));
  return hit?.movement_id ?? null;
}

/**
 * The bank listed a mail-written movement: its day becomes the movement's posting day on the
 * account, who the line prints is stated on it as on a line's own row, and the first confirmation's day,
 * source and description are kept.
 */
export function confirmTransferNoticeMovement(
  movementId: number,
  accountId: number,
  bankDateYmd: string,
  source: TransferNoticeMovementConfirmSource,
  bankDescription: string,
  dbHandle: Database = db
): void {
  recordBankPosting(movementId, accountId, bankDateYmd, dbHandle);
  recordBankCounterpart(movementId, bankDescription, dbHandle);
  dbHandle
    .prepare(
      `UPDATE transfer_notice_movements
       SET confirmed_on = ?, confirmed_source = ?, bank_description = ?
       WHERE movement_id = ? AND confirmed_on IS NULL`
    )
    .run(bankDateYmd, source, bankDescription, movementId);
}

/**
 * A transfer written from a mail (to the fund, between own accounts) is skipped by the importers'
 * transfer-leg rule, which records the posting day itself; this stamps the confirmation. A no-op
 * for any other transfer leg.
 */
export function confirmTransferNoticeMovementForTransferLeg(
  movementId: number,
  bankDateYmd: string,
  source: TransferNoticeMovementConfirmSource,
  bankDescription: string,
  dbHandle: Database = db
): void {
  dbHandle
    .prepare(
      `UPDATE transfer_notice_movements
       SET confirmed_on = ?, confirmed_source = ?, bank_description = ?
       WHERE movement_id = ? AND confirmed_on IS NULL`
    )
    .run(bankDateYmd, source, bankDescription, movementId);
}

/** Last day a bank listing is still on time: the mail's day + the grace business days. */
export function transferNoticeMovementDeadlineYmd(noticeDateYmd: string): string | null {
  let cur: string | null = noticeDateYmd;
  for (let i = 0; i < TRANSFER_NOTICE_MOVEMENT_GRACE_BUSINESS_DAYS; i++) {
    cur = nextChileBankDayYmd(cur);
    if (cur == null) return null;
  }
  return cur;
}

export type OverdueTransferNoticeMovement = {
  message_id: string;
  movement_id: number;
  date: string;
  amount: number;
  /** Null only if the deadline walk failed — treated as overdue rather than hidden. */
  deadline: string | null;
};

/**
 * Mail-written movements past the deadline that none of the account's bank documents lists, although
 * those cover every day from the mail's through the deadline. Without that cover (no daily listing,
 * a cartola not mailed yet) nothing says the money did not move.
 */
export function listOverdueTransferNoticeMovements(todayYmd: string, dbHandle: Database = db): OverdueTransferNoticeMovement[] {
  const rows = dbHandle
    .prepare(
      `SELECT message_id, movement_id, account_id, notice_date AS date, amount FROM transfer_notice_movements
       WHERE confirmed_on IS NULL AND movement_id IS NOT NULL
       ORDER BY notice_date, movement_id`
    )
    .all() as (Omit<OverdueTransferNoticeMovement, "deadline"> & { account_id: number })[];
  return rows.flatMap(({ account_id, ...r }) => {
    const deadline = transferNoticeMovementDeadlineYmd(r.date);
    const overdue = deadline == null || (todayYmd > deadline && bankDocumentsCover(account_id, r.date, deadline, dbHandle));
    return overdue ? [{ ...r, deadline }] : [];
  });
}
