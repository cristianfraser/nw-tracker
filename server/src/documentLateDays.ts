import { cardStatementLateOn, cartolaLateOn, lateIsRecent } from "nw-tracker-contracts";
import type { ImportSyncDocumentKind } from "./importSyncDocumentTypes.js";

/**
 * The day each monthly document is late from. A leaf module (no db, no scheduler) so the late-document
 * check and the Fintual retiro deadline share one rule without importing each other.
 */

/** The day a month's document of this kind is late from (`YYYY-MM-DD`, in the following month). */
export function documentLateOn(kind: ImportSyncDocumentKind, month: string): string {
  return kind === "cc_statement" ? cardStatementLateOn(month) : cartolaLateOn(month);
}

/** Whether the month's document can still be reported late on `todayYmd`: its late day is at most `LATE_DOCUMENT_RECENT_DAYS` back, or ahead. */
export function documentLateIsRecent(kind: ImportSyncDocumentKind, month: string, todayYmd: string): boolean {
  return lateIsRecent(documentLateOn(kind, month), todayYmd);
}
