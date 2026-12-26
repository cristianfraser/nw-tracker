/**
 * «Needs attention» for a broker's split notice the ledger stopped agreeing with
 * (`split-notice:<account>:<ex-date>`). The notice stated how many shares the position held at that
 * broker the day before the split (`equity_split_notices`), and the split was recorded because the
 * ledger held as many. The position's `stock_split` row follows the ledger (`stockSplitRows.ts`), so
 * a purchase or sale from before the split that arrives, changes or goes afterwards resizes it: the
 * ledger then holds shares the broker said were not there, or lacks some it said were. Judged on
 * finished ledgers only (after a broker's mails, and by the scheduler's sweep), never between two
 * writes of one import.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { SPLIT_NOTICE_UNITS_EPS } from "./brokerSplitNotifications.js";
import { db } from "./db.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { unitsText } from "./unitsText.js";

const KEY_PREFIX = "split-notice:";

export function splitNoticeConditionKey(accountId: number, exDate: string): string {
  return `${KEY_PREFIX}${accountId}:${exDate}`;
}

const SPLIT_NOTICE_CONDITION_TITLE = "Shares before a split differ from the broker's notice";

type NoticeRow = {
  account_id: number;
  cash_account_id: number;
  ex_date: string;
  units_before: number;
  units_after: number;
  account_name: string;
  cash_name: string;
};

/** Raises the condition of each split whose notices the ledger contradicts, and ends the others. */
export function reportSplitNoticeDifferences(): void {
  const rows = db
    .prepare(
      `SELECT n.account_id, n.cash_account_id, n.ex_date, n.units_before, n.units_after, a.name AS account_name, c.name AS cash_name
       FROM equity_split_notices n JOIN accounts a ON a.id = n.account_id JOIN accounts c ON c.id = n.cash_account_id
       ORDER BY n.account_id, n.ex_date, n.cash_account_id`
    )
    .all() as NoticeRow[];
  const lines = new Map<string, string[]>();
  for (const n of rows) {
    const dayBefore = addDaysIso(n.ex_date, -1);
    const held = equityBrokerHoldings(n.account_id, dayBefore, null).find((h) => h.cash_account_id === n.cash_account_id)?.units ?? 0;
    if (Math.abs(held - n.units_before) <= SPLIT_NOTICE_UNITS_EPS) continue;
    const key = splitNoticeConditionKey(n.account_id, n.ex_date);
    lines.set(key, [
      ...(lines.get(key) ?? []),
      `«${n.account_name}» against «${n.cash_name}»: the notice says ${unitsText(n.units_before, 9)} shares became ${unitsText(n.units_after, 9)} ` +
        `in the split of ${n.ex_date}; the ledger holds ${unitsText(held, 9)} on ${dayBefore}.`,
    ]);
  }
  for (const [key, body] of lines) {
    raiseConditionOnce(
      key,
      SPLIT_NOTICE_CONDITION_TITLE,
      `${body.join("\n")}\n` +
        `The two agreed when the split was recorded, so a purchase or sale from before it was added, changed or removed since: a trade booked twice, on the wrong day, or against another broker's cash. ` +
        `The shares the split added follow the ledger, so they are off by the same trade. It ends when the ledger holds what the notice says.`
    );
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!lines.has(key)) resolveAppMessages(key);
}
