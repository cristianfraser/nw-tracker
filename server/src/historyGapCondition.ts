/**
 * «Needs attention» for missing history: one condition per account, `history-gaps:<account>`, while a month between two
 * of its statements has none (`bankHistoryGaps.ts`, `cards/cardStatementGaps.ts`) or other accounts prove it moved money
 * before its first document (`accountEarlyHistory.ts`). Missing history is no error, so nothing fails on it: the
 * condition says what is missing, and ends when nothing is. Its body is the state when it was raised; the documents
 * page and the account's own page show it as it is now.
 *
 * **Old history is listed, recent history asks for attention.** A recent month raises it unread; one whose
 * statement was late long ago is written already read. Closed by hand it stays closed while nothing is added
 * (`conditionFacts.ts`), so a fact is one missing month and nothing that moves by itself: a stretch that one more
 * statement made shorter, or cut in two, holds nothing new. The bank facts are also written by migration 597, for the
 * notices raised before they had any.
 */
import type { Database } from "better-sqlite3";
import { addCalendarMonths } from "nw-tracker-contracts";
import { accountEarlyHistory } from "./accountEarlyHistory.js";
import { settleAccountEarlyHistory } from "./accountEarlyHistorySettle.js";
import { hasOpenAppMessage, markConditionRead, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { bankDocumentsFirstDay } from "./bankDataCoverage.js";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { cardStatementGaps, missingMonthsText } from "./cards/cardStatementGaps.js";
import { settleCardStatementGaps } from "./cards/cardStatementGapsSettle.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { conditionFactsHeld } from "./conditionFacts.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { documentLateIsRecent } from "./documentLateDays.js";
import { cardDaysOnFile } from "./ownMoneyOtherSide.js";

export function historyGapsConditionKey(accountId: number): string {
  return `history-gaps:${accountId}`;
}

const eachMonth = (what: string, g: { first_missing_month: string; last_missing_month: string }): string[] => {
  const out: string[] = [];
  for (let m = g.first_missing_month; m <= g.last_missing_month; m = addCalendarMonths(m, 1)) out.push(`${what} ${m}`);
  return out;
};

const TITLE = "Statements missing from history";

type MissingHistory = { facts: string[]; line: string; recent: boolean };

function missingHistory(accountId: number, dbHandle: Database): MissingHistory[] {
  const today = chileCalendarTodayYmd();
  const early = accountEarlyHistory(accountId);
  return [
    ...(early == null
      ? []
      : [
          {
            facts: ["History before its first document"],
            line: `Before ${early.before_day}, its first document on file: money moved on this account from ${early.first_evidence_day} on, as other documents show; its own movements of that time are not on file.`,
            recent: false,
          },
        ]),
    ...openBankHistoryGaps(accountId, dbHandle).map((g) => ({
      facts: eachMonth("Bank statement", g),
      line: `${missingMonthsText(g)}: no bank statement on file; the balance went from ${g.balance_before} to ${g.balance_after} ${g.currency.toUpperCase()} (net ${g.net}).`,
      recent: documentLateIsRecent("checking_cartola", g.last_missing_month, today),
    })),
    ...cardStatementGaps(accountId).map((g) => ({
      facts: eachMonth(`Card statement ${g.currency.toUpperCase()}`, g),
      line:
        `${missingMonthsText(g)}: no card statement in ${g.currency.toUpperCase()} on file` +
        (g.known_from > g.from_day
          ? `; what the card owes${g.currency === cardBillingCurrency(accountId) ? "" : ` in ${g.currency.toUpperCase()}`} is not known from ${g.from_day} until ${g.known_from}, and no total counts it.`
          : "."),
      recent: documentLateIsRecent("cc_statement", g.last_missing_month, today),
    })),
  ];
}

/**
 * Raises or ends the account's condition by what is missing of its history now, whatever was missing before. Unread only
 * while a recent month is missing: one that joins raises it again as news, and once none is left (the month arrived, or
 * grew old) the open notice is marked read. A person's own mark stands: nothing but a recent month they have not
 * been told of makes it unread.
 */
export function reportHistoryGaps(accountId: number, dbHandle: Database = db): void {
  const missing = missingHistory(accountId, dbHandle);
  const key = historyGapsConditionKey(accountId);
  if (missing.length === 0) {
    resolveAppMessages(key);
    return;
  }
  const account = dbHandle.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string } | undefined;
  if (account == null) throw new Error(`history gaps: account ${accountId} not found`);
  const known = conditionFactsHeld(key);
  const newRecent = missing.some((m) => m.recent && m.facts.some((f) => !known.has(f)));
  // A recent month joining an open condition that was only listed is news: an open row is edited in place, unread by nobody.
  if (newRecent && hasOpenAppMessage(key)) resolveAppMessages(key);
  raiseConditionOnce(
    key,
    TITLE,
    `«${account.name}» has ${missing.length === 1 ? "a stretch" : `${missing.length} stretches`} of history with no document on file. ` +
      `Everything after each is imported; the movements of that time are not on file. ` +
      `Importing a missing statement (the bank's site, or an upload on the account's page) fills it.\n` +
      missing.map((m) => m.line).join("\n"),
    { facts: missing.flatMap((m) => m.facts), read: !newRecent }
  );
  if (!missing.some((m) => m.recent)) markConditionRead(key);
}

/** The first day a document of the account answers for, as its mark is dated: a card's by its billing currency. */
function firstDocumentDay(accountId: number, cards: ReadonlySet<number>): string | null {
  return cards.has(accountId) ? cardDaysOnFile(accountId, cardBillingCurrency(accountId)).first : bankDocumentsFirstDay(accountId);
}

/**
 * After documents of the account were imported: its condition by what is missing now. When one reaches back past the
 * day of the account's mark, the marks are worked out again first; a mark no document moved waits for the night.
 */
export function reportHistoryGapsAfterImport(accountId: number): void {
  const early = accountEarlyHistory(accountId);
  const stale = early != null && firstDocumentDay(accountId, new Set(listCreditCardMasterAccountIds())) !== early.before_day;
  const changed = stale ? settleAccountEarlyHistory() : [];
  for (const id of new Set([accountId, ...changed])) reportHistoryGaps(id);
}

/** In every card-line write: the card's statement gaps from the statements on file now, and its condition when they or its mark may have moved. */
export function settleCardHistoryGaps(accountId: number): void {
  if (settleCardStatementGaps(accountId) || accountEarlyHistory(accountId) != null) reportHistoryGapsAfterImport(accountId);
}

/** Whether documents of the account are missing. */
export const hasMissingHistory = (accountId: number): boolean => missingHistory(accountId, db).length > 0;
