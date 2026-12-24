/**
 * «Needs attention» for history gaps (`bankHistoryGaps.ts`): one condition per account while it has
 * an open gap, `history-gaps:<account>`. A gap is no error (the statements that would fill it were
 * never mailed, or not yet fetched), so nothing fails on it: the condition only says which months
 * are missing, and ends when the last gap of the account closes. Its body is the gaps at the time
 * it was raised; the documents page shows them as they are now.
 */
import type { Database } from "better-sqlite3";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { db } from "./db.js";

export function historyGapsConditionKey(accountId: number): string {
  return `history-gaps:${accountId}`;
}

const HISTORY_GAPS_CONDITION_TITLE = "Bank statements missing from history";

/** Raises or ends the account's condition by its open gaps. */
export function reportBankHistoryGaps(accountId: number, dbHandle: Database = db): void {
  const gaps = openBankHistoryGaps(accountId, dbHandle);
  const key = historyGapsConditionKey(accountId);
  if (gaps.length === 0) {
    resolveAppMessages(key);
    return;
  }
  const account = dbHandle.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string } | undefined;
  if (account == null) throw new Error(`history gaps: account ${accountId} not found`);
  const lines = gaps.map((g) => {
    const months = g.first_missing_month === g.last_missing_month ? g.first_missing_month : `${g.first_missing_month} to ${g.last_missing_month}`;
    return `${months}: no statement on file; the balance went from ${g.balance_before} to ${g.balance_after} ${g.currency.toUpperCase()} (net ${g.net}).`;
  });
  raiseConditionOnce(
    key,
    HISTORY_GAPS_CONDITION_TITLE,
    `«${account.name}» has ${gaps.length === 1 ? "a stretch" : `${gaps.length} stretches`} of history with no bank statement. ` +
      `The statements after each were imported, and the balance crosses it by the net the bank states; the movements of those months are not on file. ` +
      `Importing a missing statement (the bank's site, or an upload on the account's page) fills it.\n` +
      lines.join("\n")
  );
}
