/**
 * Accounts that moved money before the first day any of their documents answers for (`account_early_history`): the
 * other side is on file, theirs is not. Such an account carries the «history before <day> missing» mark
 * (`positionOpeningView.ts`), which is what explains the moves left with one side only. Read here;
 * `accountEarlyHistorySettle.ts` says what proves it and writes it.
 */
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";

export type AccountEarlyHistory = {
  /** The first day a document of the account answers for. */
  before_day: string;
  /** The oldest day something else on file states of it. */
  first_evidence_day: string;
};

export function accountEarlyHistory(accountId: number): AccountEarlyHistory | null {
  return dbStateMemo("account_early_history", accountId, () => {
    const row = db.prepare(`SELECT before_day, first_evidence_day FROM account_early_history WHERE account_id = ?`).get(accountId);
    return (row as AccountEarlyHistory | undefined) ?? null;
  });
}
