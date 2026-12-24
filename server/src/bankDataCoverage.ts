/**
 * Which days the bank's own documents on file answer for, per account: the periods of its imported
 * cartolas (`checking_cartola_imports`, the cuenta vista's too) and its recent-movements listings
 * (`bank_listing_reads`, from the day after the oldest row printed through the day it was read). A day inside one
 * is known: a movement of that day no document lists did not happen. Any other day is only unknown —
 * no feed, a cartola not mailed yet, one refused.
 *
 * A leaf module, so the importers can record into it without a cycle.
 */
import type { Database } from "better-sqlite3";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { db } from "./db.js";
import { cartolaClosingDay, cartolaOpeningDay, type CartolaMonthPeriod } from "./checkingCartolaMonthBounds.js";

/**
 * Record a whole listing of `accountId` read on `readOn` (Chile day), printing rows of `rowDays`. A
 * recent-movements window may cut its oldest day short, so that day does not count.
 */
export function recordBankListingRead(accountId: number, readOn: string, rowDays: readonly string[], dbHandle: Database = db): void {
  const oldest = rowDays.reduce((min, d) => (d < min ? d : min), readOn);
  const listedFrom = oldest < readOn ? addDaysIso(oldest, 1) : readOn;
  dbHandle
    .prepare(
      `INSERT INTO bank_listing_reads (account_id, read_on, listed_from) VALUES (?, ?, ?)
       ON CONFLICT (account_id, read_on) DO UPDATE SET listed_from = MIN(listed_from, excluded.listed_from)`
    )
    .run(accountId, readOn, listedFrom);
}

/** The days each bank document of the account answers for, earliest first. */
function documentSpans(accountId: number, dbHandle: Database): { first: string; last: string }[] {
  const cartolas = dbHandle
    .prepare(`SELECT period_month, period_from, period_to FROM checking_cartola_imports WHERE account_id = ?`)
    .all(accountId) as CartolaMonthPeriod[];
  const listings = dbHandle
    .prepare(`SELECT listed_from AS first, read_on AS last FROM bank_listing_reads WHERE account_id = ?`)
    .all(accountId) as { first: string; last: string }[];
  return [
    // The opening day's closing balance opens the cartola: its movements start the day after.
    ...cartolas.map((c) => ({ first: addDaysIso(cartolaOpeningDay(c), 1), last: cartolaClosingDay(c) })),
    ...listings,
  ].sort((a, b) => a.first.localeCompare(b.first));
}

/**
 * The last day any bank document of the account answers for, null when it has none. Days before it may
 * still be unknown (a missing cartola), but the documents after such a hole already state the balance
 * it must lead to, so nothing is written there from other evidence.
 */
export function bankDocumentsCoveredThrough(accountId: number, dbHandle: Database = db): string | null {
  return documentSpans(accountId, dbHandle).reduce<string | null>((max, s) => (max == null || s.last > max ? s.last : max), null);
}

/** Whether the account's bank documents together answer for every day from `from` through `to`. */
export function bankDocumentsCover(accountId: number, from: string, to: string, dbHandle: Database = db): boolean {
  let unknownFrom = from;
  for (const s of documentSpans(accountId, dbHandle)) {
    if (s.first > unknownFrom) break;
    if (s.last >= unknownFrom) unknownFrom = addDaysIso(s.last, 1);
  }
  return unknownFrom > to;
}
