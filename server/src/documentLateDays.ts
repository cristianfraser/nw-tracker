import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import type { ImportSyncDocumentKind } from "./importSyncDocumentTypes.js";

/**
 * The day each monthly document is late from. A leaf module (no db, no scheduler) so the late-document
 * check and the Fintual retiro deadline share one rule without importing each other.
 */

/** Cartola mails come in the first weeks of the next month; by the 25th one is overdue. */
export const CARTOLA_LATE_DAY = 25;
/** The matrix month is the close's month; closes fall late in the month and the mail follows by 2–3 days. */
export const CARD_STATEMENT_LATE_DAY = 7;

/** Only months that went late this recently notify: old holes in the history stay quiet. */
export const LATE_DOCUMENT_RECENT_DAYS = 60;

/** The day a month's document of this kind is late from (`YYYY-MM-DD`, in the following month). */
export function documentLateOn(kind: ImportSyncDocumentKind, month: string): string {
  const day = kind === "cc_statement" ? CARD_STATEMENT_LATE_DAY : CARTOLA_LATE_DAY;
  return `${addCalendarMonths(month, 1)}-${String(day).padStart(2, "0")}`;
}

/** Whether the month's document can still be reported late on `todayYmd`: its late day is at most {@link LATE_DOCUMENT_RECENT_DAYS} back, or ahead. */
export function documentLateIsRecent(kind: ImportSyncDocumentKind, month: string, todayYmd: string): boolean {
  return documentLateOn(kind, month) >= addDaysIso(todayYmd, -LATE_DOCUMENT_RECENT_DAYS);
}
