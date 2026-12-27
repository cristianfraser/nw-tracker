import { addCalendarMonths, cardStatementLateOn, lateIsRecent } from "nw-tracker-contracts";
import type { ImportSyncDocumentKind } from "./importSyncDocumentTypes.js";

/**
 * The day each monthly document is late from. A leaf module (no db, no scheduler) so the late-document
 * check and the Fintual retiro deadline share one rule without importing each other.
 */

/** Cartola mails come in the first weeks of the next month; by the 25th one is overdue. */
export const CARTOLA_LATE_DAY = 25;

/** The day a month's document of this kind is late from (`YYYY-MM-DD`, in the following month). */
export function documentLateOn(kind: ImportSyncDocumentKind, month: string): string {
  return kind === "cc_statement" ? cardStatementLateOn(month) : `${addCalendarMonths(month, 1)}-${CARTOLA_LATE_DAY}`;
}

/** Whether the month's document can still be reported late on `todayYmd`: its late day is at most `LATE_DOCUMENT_RECENT_DAYS` back, or ahead. */
export function documentLateIsRecent(kind: ImportSyncDocumentKind, month: string, todayYmd: string): boolean {
  return lateIsRecent(documentLateOn(kind, month), todayYmd);
}
