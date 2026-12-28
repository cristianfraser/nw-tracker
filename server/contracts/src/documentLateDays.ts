import { addDaysIso } from "./formats/dates.js";
import { addCalendarMonths } from "./formats/months.js";

/**
 * When a card statement or a cartola that has not come is late, and how long a late document is news. The server's
 * late-document check and the ingest commands that hold a document for an account share it.
 */

/** The matrix month is the close's month; closes fall late in the month and the mail follows by 2–3 days. */
const CARD_STATEMENT_LATE_DAY = 7;

/** Cartola mails come in the first weeks of the next month; by the 25th one is overdue. */
const CARTOLA_LATE_DAY = 25;

/** Only what went late this recently notifies: old holes in the history stay quiet. */
export const LATE_DOCUMENT_RECENT_DAYS = 60;

/**
 * How long anything may wait for the document that settles it before the wait itself is a failure: a pending mail, a
 * cartola waiting for evidence, a payslip's copy, a split notice. Past it, the step that carries it fails on every run.
 */
export const PENDING_LIMIT_DAYS = 45;

/** The day the card statement that closes in `month` is late from (in the following month). */
export function cardStatementLateOn(month: string): string {
  return `${addCalendarMonths(month, 1)}-${String(CARD_STATEMENT_LATE_DAY).padStart(2, "0")}`;
}

/** The day the cartola of `month` is late from (in the following month). */
export function cartolaLateOn(month: string): string {
  return `${addCalendarMonths(month, 1)}-${CARTOLA_LATE_DAY}`;
}

/** Whether what was due on `day` is still news on `todayYmd`. */
export function lateIsRecent(day: string, todayYmd: string): boolean {
  return day >= addDaysIso(todayYmd, -LATE_DOCUMENT_RECENT_DAYS);
}
