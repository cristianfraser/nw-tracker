/**
 * Cross-path dedup: a checking movement being imported (web-paste "últimos movimientos" or cartola
 * PDF) may already be represented by a **manual internal transfer leg** (`account_id IS NULL`,
 * `from`/`to` both set) touching the checking account — e.g. a brokerage_CLP ↔ cuenta corriente
 * transit recorded by hand before the bank statement was imported. Re-inserting the bank row would
 * double-count the account, so the importer skips it and lets the single transfer row stand.
 *
 * Matching is by (account, signed amount in the account's currency, date window): the transfer's
 * signed impact on the account equals the bank movement's amount (abono +, cargo −) to the coin. The date is a window,
 * not an exact match: Chilean bank cutoff is ~14:00, so a transfer made after cutoff — or on a
 * weekend/holiday — posts on the **next business day**. So a bank row dated `D` can match a transfer
 * logged anywhere in `[priorChileBankDay(D), D]` (the prior bank day, any weekend/holiday
 * days between, and `D` itself). A `consumed` set enforces one-to-one matching, and candidates
 * closest to the bank date win first.
 */
import { HOME_CURRENCY, currencyMinorDigits } from "./displayUnits.js";
import { movementSourceKindInSql } from "./flows/flowEvidence.js";
import { moveHandReturnAnswer } from "./handReturnLinks.js";
import { bankLineOf, type BankLine } from "./movementListingFacts.js";
import { deleteMovements } from "./movementWrites.js";
import { stateBankLineOnTransfer } from "./transferBankLine.js";
import { adoptMovementFlow } from "./flows/flowIdentity.js";
import { checkingMovementPurchaseKey } from "./expenseKeys.js";
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { bankListedSql } from "./bankListedMovements.js";
import { chileHolidaysCoveredFromYear, nextChileBankDayYmd, priorChileBankDayYmd } from "./marketHolidays.js";
import {
  MOVEMENT_AMOUNT_COLUMNS_SQL,
  MOVEMENT_CLP_LEG_SQL,
} from "./movementAmounts.js";
import { bucketSlugForAccountId } from "./accountBucket.js";
import { recordBankCounterpart } from "./bankCounterpart.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { brokerByAccount, lineMayBeOf, linesLeftFor } from "./brokerBankLines.js";
import { isMovementBalanceCashCategory, listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";


import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL, bankPostedOn, occurredOnBasis, recordBankPosting } from "./movementBankPostings.js";
import { inStatedOrder } from "./sameDayOrder.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";

type TransferLegRow = MovementTransferRow & { id: number };

/** Transfers `m` with `leg.account_id`, the account read (bound once), and their posting row on it. */
const LEG_FROM_SQL = `movements m JOIN (SELECT ? AS account_id) leg ON leg.account_id IN (m.from_account_id, m.to_account_id)
       LEFT JOIN movement_bank_postings bp ON bp.movement_id = m.id AND bp.account_id = leg.account_id`;

/**
 * The day the bank is known to have posted transfer `m` on `leg.account_id`: its posting row, else the day of the
 * cartola that listed the leg, which stores no posting row when it is the movement's own day. Without
 * it a leg one cartola lists passed for the next cartola's equal line of the next bank day when that cartola was
 * read later. The cartola's day is on the merge that folded the leg's row, or on the row's own evidence when
 * the row itself became the transfer (its stated amount says which leg it was).
 */
const KNOWN_POSTING_SQL = `COALESCE(bp.posted_on,
  (SELECT CASE WHEN leg.account_id = m.from_account_id THEN IIF(g.out_listed_period IS NULL, NULL, g.out_listed_on)
               ELSE IIF(g.in_listed_period IS NULL, NULL, g.in_listed_on) END
     FROM movement_mirror_merges g WHERE g.transfer_movement_id = m.id),
  (SELECT e.stated_on FROM flow_evidence e
     WHERE e.source_table = 'movements' AND e.source_row_id = m.id AND e.source_kind = 'cartola'
       AND leg.account_id = IIF(e.stated_amount_minor < 0, m.from_account_id, m.to_account_id)))`;

/**
 * Id of an existing internal transfer leg touching `accountId` (a cash account held in `currency`)
 * whose signed delta in that currency on it (`signedNativeDeltaForAccountMovement` — a transfer's
 * own leg, the counter leg of a conversion, the dollar leg of a wire booking, a `pago_tarjeta`
 * from the account) equals `amountSigned` to the currency's coin and that the bank row dated
 * `bankDateYmd` describes, not yet claimed — else null. A leg with no leg in `currency` moves
 * nothing on the account and never matches. A leg whose bank posting on this account is already
 * known ({@link KNOWN_POSTING_SQL}) matches only that exact day, so the monthly cartola finds the
 * leg the daily xlsx confirmed however far its real date sits; a leg with no known posting matches
 * inside the bank-day window ending at the bank date (`[priorChileBankDay(bankDate),
 * bankDate]`), across a month boundary too. Candidates closest to the bank date are preferred
 * (same-day before an earlier day).
 *
 * The caller that consumes the match records the bank date with {@link claimTransferLegForBankRow}.
 */
export function findMatchingTransferLegId(
  accountId: number,
  currency: string,
  bankDateYmd: string,
  amountSigned: number,
  consumed: Set<number>,
  dbHandle: Database = db
): number | null {
  if (!Number.isFinite(amountSigned) || amountSigned === 0) return null;
  const coins = 10 ** currencyMinorDigits(currency);
  const target = Math.round(amountSigned * coins);
  const windowStart = priorChileBankDayYmd(bankDateYmd) ?? bankDateYmd;
  const statedDayWindowStart = postingWindowStartOf(bankDateYmd);
  const rows = dbHandle
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL},
              m.occurred_on, m.note, m.units_delta, m.flow_kind, ${KNOWN_POSTING_SQL} AS posted_on, ${STATED_DAY_SQL} AS stated_day
       FROM ${LEG_FROM_SQL}
       WHERE m.account_id IS NULL
         AND (
           ${KNOWN_POSTING_SQL} = ?
           OR (${KNOWN_POSTING_SQL} IS NULL AND m.occurred_on >= ? AND m.occurred_on <= ?)
         )`
    )
    .all(accountId, bankDateYmd, statedDayWindowStart, bankDateYmd) as (TransferLegRow & { posted_on: string | null; stated_day: number })[];
  const legs = inStatedOrder(rows).map((r) => ({
    id: r.id,
    posted_on: r.posted_on,
    occurred_on: r.occurred_on,
    signed_coins: Math.round(signedNativeDeltaForAccountMovement(r, accountId, currency) * coins),
    stated_day: r.stated_day === 1,
    // A listing in another currency prints no broker to hold the leg to.
    broker: null,
  }));
  return pickTransferLegForBankRow(legs, bankDateYmd, windowStart, statedDayWindowStart, target, consumed, null);
}

/** The broker at the other end of a leg touching `accountId`. */
export function legBroker(
  leg: { from_account_id: number | null; to_account_id: number | null },
  accountId: number,
  brokers: ReadonlyMap<number, BrokerSlug>
): BrokerSlug | null {
  const other = leg.from_account_id === accountId ? leg.to_account_id : leg.from_account_id;
  return other == null ? null : (brokers.get(other) ?? null);
}

/** A transfer leg touching the account, as {@link pickTransferLegForBankRow} reads it. */
export type TransferLegCandidate = {
  id: number;
  /** The leg's known bank posting on the account ({@link KNOWN_POSTING_SQL}), else null. */
  posted_on: string | null;
  occurred_on: string;
  /** Its signed delta on the account, in the currency's coin. */
  signed_coins: number;
  /** Written from a mail that states its day and not yet listed by the bank ({@link STATED_DAY_SQL}). */
  stated_day: boolean;
  /** The broker whose account is at its other end ({@link legBroker}), else null. */
  broker: BrokerSlug | null;
};

/** Every transfer leg touching `accountId`, a peso account, as {@link pickTransferLegForBankRow} reads it. */
export function loadTransferLegs(accountId: number, dbHandle: Database = db): TransferLegCandidate[] {
  const rows = dbHandle
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL},
              m.occurred_on, m.note, m.units_delta, m.flow_kind, ${KNOWN_POSTING_SQL} AS posted_on, ${STATED_DAY_SQL} AS stated_day
       FROM ${LEG_FROM_SQL}
       WHERE m.account_id IS NULL`
    )
    .all(accountId) as (TransferLegRow & { posted_on: string | null; stated_day: number })[];
  const brokers = brokerByAccount();
  const coins = 10 ** currencyMinorDigits(HOME_CURRENCY);
  return inStatedOrder(rows).map((r) => ({
    id: r.id,
    posted_on: r.posted_on,
    occurred_on: r.occurred_on,
    signed_coins: Math.round(signedNativeDeltaForAccountMovement(r, accountId, HOME_CURRENCY) * coins),
    stated_day: r.stated_day === 1,
    broker: legBroker(r, accountId, brokers),
  }));
}

/**
 * Transfer `m` was written from a mail and no bank document lists it yet (`bankListedSql`): its day
 * is the one the mail states, so a bank row is held to it by {@link postingWindowStartOf}, the
 * window the mail's own side uses.
 */
export const STATED_DAY_SQL = `(NOT (${bankListedSql("m")}))`;

/**
 * {@link findMatchingTransferLegId}'s rule over given legs (pure): a leg with a known posting
 * matches only that day, one with none the window `[windowStart, bankDate]`, or the one from
 * `statedDayWindowStart` when a mail states its day; the same signed coin;
 * not consumed; never another broker's leg than the one the row prints; legs with a known posting
 * first, then the latest day, then the first given (the loaders give each day `inStatedOrder`).
 */
export function pickTransferLegForBankRow(
  legs: readonly TransferLegCandidate[],
  bankDateYmd: string,
  windowStart: string,
  statedDayWindowStart: string,
  targetCoins: number,
  consumed: ReadonlySet<number>,
  printed: BrokerSlug | null
): number | null {
  const candidates = legs
    .filter((r) =>
      r.posted_on != null
        ? r.posted_on === bankDateYmd
        : r.occurred_on >= (r.stated_day ? statedDayWindowStart : windowStart) && r.occurred_on <= bankDateYmd
    )
    .sort(
      (a, b) =>
        Number(b.posted_on != null) - Number(a.posted_on != null) ||
        (a.occurred_on === b.occurred_on ? 0 : a.occurred_on < b.occurred_on ? 1 : -1)
    );
  for (const r of candidates) {
    if (consumed.has(r.id) || !lineMayBeOf(printed, r.broker)) continue;
    if (r.signed_coins === targetCoins) return r.id;
  }
  return null;
}

/** Claim a matched transfer leg for the bank row that lists it: records the bank's posting day, and its line (null: a feed that writes no rows). */
export function claimTransferLegForBankRow(
  transferMovementId: number,
  accountId: number,
  bankDateYmd: string,
  line: BankLine | null,
  dbHandle: Database = db
): void {
  // Listed again on the same bank day, its own day rests on what it did: a listing's fetch day stays one an earlier day replaces.
  const listedAgain = bankPostedOn(transferMovementId, accountId, dbHandle) === bankDateYmd;
  recordBankPosting(transferMovementId, accountId, bankDateYmd, dbHandle, listedAgain ? occurredOnBasis(transferMovementId, accountId, dbHandle) : "evidence");
  if (line != null) stateBankLineOnTransfer(transferMovementId, accountId, line, dbHandle);
}

/**
 * States who the bank line that lists a transfer prints (`bank_row_counterparts`), as a row of its own would have it:
 * whether the transfer or its line was written first may leave nothing different. Between two accounts whose lines
 * are both listed the paying side's speaks.
 */
export function recordTransferLegCounterpart(transferId: number, accountId: number, description: string, dbHandle: Database = db): void {
  const legs = dbHandle.prepare(`SELECT from_account_id AS payer, to_account_id AS payee FROM movements WHERE id = ?`).get(transferId) as { payer: number | null; payee: number | null };
  if (accountId === legs.payee && legs.payer != null && listMovementBalanceCashAccountIds().includes(legs.payer)) return;
  recordBankCounterpart(transferId, description, dbHandle);
}

/** True when a bank movement dated `bankDate` could be a transfer effective on `transferDate`
 * (`priorChileBankDay(bankDate) <= transferDate <= bankDate`). Exported for the mirror-pair
 * high-confidence tier (movementMirrorPairs.ts), which reuses this exact window so batch
 * conversions stay inside the cartola re-import dedupe window by construction. */
export function bankDateMatchesTransferDate(bankDate: string, transferDate: string): boolean {
  if (bankDate < transferDate) return false;
  if (bankDate === transferDate) return true;
  const prior = priorChileBankDayYmd(bankDate);
  return prior != null && prior <= transferDate;
}

/**
 * Days from a payment to its posting in a year whose holidays are not on file: the longest run of
 * closed days, three holidays joined to a weekend (September 17 to 19 from a Monday, 18 to 20 from a
 * Wednesday), ends six days after a payment made before it. The year's end stays inside it: with
 * the banks closed on 31 December and on 1 January (and on 2 January when the 1st is a Sunday), the
 * longest wait is five days, a payment on Wednesday the 30th posted on Monday the 4th (Thursday the
 * 31st, Friday the 1st, the weekend); a test walks every weekday the 30th can fall on.
 */
const POSTING_WINDOW_DAYS_WITHOUT_CALENDAR = 6;

/**
 * The earliest day a payment the bank posted on `bankDate` can have been made, for evidence that
 * states the payment day itself (a payment receipt, a mail-written movement): the business day
 * before. The business days of a year before the holiday calendar starts are not known
 * (`chileHolidaysCoveredFromYear`; a holiday there reads as a working day and the window would miss
 * the real payment day), so there the window is counted in calendar days. The one rule for both
 * directions: a receipt looking for its bank row ({@link bankDateInPostingWindowOf}) and a bank row
 * looking for the movement a mail wrote. Were they two rules, a payment written from its receipt
 * before a holiday of such a year was not found by its cartola row, which was added beside it.
 */
export function postingWindowStartOf(bankDate: string): string {
  if (Number(bankDate.slice(0, 4)) >= chileHolidaysCoveredFromYear()) return priorChileBankDayYmd(bankDate) ?? bankDate;
  return addDaysIso(bankDate, -POSTING_WINDOW_DAYS_WITHOUT_CALENDAR);
}

/** Whether the bank can have posted on `bankDate` a payment its evidence says was made on `paidOn`. */
export function bankDateInPostingWindowOf(bankDate: string, paidOn: string): boolean {
  return paidOn <= bankDate && postingWindowStartOf(bankDate) <= paidOn;
}

/** The last day {@link bankDateInPostingWindowOf} accepts for a payment made on `paidOn`. */
export function lastPostingDayOf(paidOn: string): string {
  if (Number(paidOn.slice(0, 4)) < chileHolidaysCoveredFromYear()) return addDaysIso(paidOn, POSTING_WINDOW_DAYS_WITHOUT_CALENDAR);
  const next = nextChileBankDayYmd(paidOn);
  if (next == null) throw new Error(`No Chilean business day on file after ${paidOn}: run the calendar.holidays ingest`);
  return next;
}

/**
 * Reverse direction: a checking bank row (web-paste / cartola) was imported *before* the matching
 * internal transfer was recorded by hand. The deleted row's date is kept as the transfer's bank
 * posting on that account (`movement_bank_postings`). Inserting the transfer would double-count the checking
 * account, so when a transfer touching a cartola checking account is created we remove the already
 * imported bank row it supersedes — leaving the single transfer as the one representation (symmetric
 * with the import-time skip); the transfer adopts the row's flow first. Matching is signed amount +
 * the same business-day window, one-to-one; a row that prints the broker at the other end goes first.
 */
export function supersedeImportedCheckingRowsForTransfer(
  transferMovementId: number,
  fromAccountId: number,
  toAccountId: number,
  amountClp: number,
  occurredOn: string,
  dbHandle: Database = db
): { removed_ids: number[] } {
  const mag = Math.abs(amountClp);
  const removed_ids: number[] = [];
  if (!Number.isFinite(mag) || mag === 0) return { removed_ids };
  const brokers = brokerByAccount();
  // to-endpoint sees +abono, from-endpoint sees −cargo.
  for (const [endpoint, signed] of [
    [toAccountId, mag] as const,
    [fromAccountId, -mag] as const,
  ]) {
    const slug = bucketSlugForAccountId(endpoint);
    if (!slug || !isMovementBalanceCashCategory(slug)) continue;
    // Matched on the bank's day: a post-cutoff daily row is stored on an earlier day with the
    // bank's day as its posting row.
    const candidates = dbHandle
      .prepare(
        `SELECT m.id, ${BANK_POSTED_ON_SQL} AS bank_posted_on FROM movements m ${BANK_POSTING_JOIN_SQL}
         WHERE m.account_id = ?
           AND ABS(${MOVEMENT_CLP_LEG_SQL} - ?) < 0.5
           AND ${BANK_POSTED_ON_SQL} >= ?
           AND ${BANK_POSTED_ON_SQL} <= date(?, '+10 days')
           AND ${movementSourceKindInSql("m", ["cartola", "daily_listing"])}
         ORDER BY ${BANK_POSTED_ON_SQL} ASC, m.id ASC`
      )
      .all(endpoint, endpoint, Math.round(signed), occurredOn, occurredOn) as { id: number; bank_posted_on: string }[];
    const fitting = candidates.filter((r) => bankDateMatchesTransferDate(r.bank_posted_on, occurredOn));
    const match = linesLeftFor(fitting, legBroker({ from_account_id: fromAccountId, to_account_id: toAccountId }, endpoint, brokers))[0];
    if (!match) continue;
    // Adoption (F9 step 4): the transfer is the money the bank row listed, so it takes over the
    // row's flow and whatever the user hung off it (a category, a refund mark, a note).
    moveHandReturnAnswer(match.id, transferMovementId, dbHandle);
    adoptMovementFlow(match.id, transferMovementId, checkingMovementPurchaseKey(transferMovementId), dbHandle);
    const line = bankLineOf(match.id, dbHandle);
    deleteMovements([match.id], dbHandle);
    removed_ids.push(match.id);
    // The deleted row was the bank's listing: its bank day is the transfer's posting day here.
    claimTransferLegForBankRow(transferMovementId, endpoint, match.bank_posted_on, line, dbHandle);
  }
  return { removed_ids };
}
