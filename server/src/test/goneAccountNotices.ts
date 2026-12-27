import { db } from "../db.js";

/** Drops the missing-history notices other test files left for accounts that are gone: SQLite gives an id again, and its new account would inherit them. */
export function dropHistoryNoticesOfGoneAccounts(): void {
  for (const table of ["app_messages", "condition_facts"]) {
    db.prepare(
      `DELETE FROM ${table} WHERE condition_key LIKE 'history-gaps:%'
         AND CAST(substr(condition_key, length('history-gaps:') + 1) AS INTEGER) NOT IN (SELECT id FROM accounts)`
    ).run();
  }
}
