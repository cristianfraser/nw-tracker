/**
 * The day a bank line is judged by when a broker's mail looks for it: the one the bank's own transfer mail states, else
 * the bank's. Both are what a document says of the line, whichever was read first. The day the line is stored on
 * is not: a listing read before the bank's day stores the day of the read (`checkingPartialMovementsImport.ts`).
 */
import type { Database } from "better-sqlite3";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";

/** Reads the days of the lines of one account once: `(movement, its bank day) → day`. */
export function bankLineDays(accountId: number, dbHandle: Database = db): (movementId: number, bankDay: string) => string {
  const mailed = new Map(
    dbHandle
      .prepare(
        `SELECT p.movement_id, substr(n.sent_at_chile, 1, 10) FROM movement_transfer_notices p
         JOIN bank_transfer_notices n ON n.message_id = p.message_id WHERE p.account_id = ?`
      )
      .raw()
      .all(accountId) as [number, string][]
  );
  return (movementId, bankDay) => {
    const day = mailed.get(movementId);
    return day != null && bankDateMatchesTransferDate(bankDay, day) ? day : bankDay;
  };
}

/**
 * The day a transfer takes when its line and its mail state two: the mail's when the bank dated the line
 * after it and that date is the wire's posting (`bankDateMatchesTransferDate`), else the line's own.
 */
export function transferDayOfLine(lineDay: string, mailDay: string): string {
  return mailDay < lineDay && bankDateMatchesTransferDate(lineDay, mailDay) ? mailDay : lineDay;
}
