/**
 * «Needs attention» for missing history: one condition per account, `history-gaps:<account>`, while a month between two
 * of its statements has none (`bankHistoryGaps.ts`, `cards/cardStatementGaps.ts`) or other accounts prove it moved money
 * before its first document (`accountEarlyHistory.ts`). Missing history is no error, so nothing fails on it: the
 * condition says what is missing, and ends when nothing is. Its body is the state when it was raised; the documents
 * page and the account's own page show it as it is now.
 *
 * **Old history is listed, recent history asks for attention.** A recent month raises it unread; one whose
 * statement was late long ago is written already read. Closed by hand it stays closed while nothing is added
 * (`conditionFacts.ts`), so a fact says which months are missing and nothing that moves by itself.
 */
import type { Database } from "better-sqlite3";
import { accountEarlyHistory } from "./accountEarlyHistory.js";
import { settleAccountEarlyHistory } from "./accountEarlyHistorySettle.js";
import { hasOpenAppMessage, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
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

const TITLE = "Statements missing from history";

type MissingHistory = { fact: string; line: string; recent: boolean };

function missingHistory(accountId: number, dbHandle: Database): MissingHistory[] {
  const today = chileCalendarTodayYmd();
  const early = accountEarlyHistory(accountId);
  return [
    ...(early == null
      ? []
      : [
          {
            fact: `History before ${early.before_day}`,
            line: `Before ${early.before_day}, its first document on file: money moved on this account from ${early.first_evidence_day} on, as other documents show; its own movements of that time are not on file.`,
            recent: false,
          },
        ]),
    ...openBankHistoryGaps(accountId, dbHandle).map((g) => ({
      fact: `Bank statements ${missingMonthsText(g)}`,
      line: `${missingMonthsText(g)}: no bank statement on file; the balance went from ${g.balance_before} to ${g.balance_after} ${g.currency.toUpperCase()} (net ${g.net}).`,
      recent: documentLateIsRecent("checking_cartola", g.last_missing_month, today),
    })),
    ...cardStatementGaps(accountId).map((g) => ({
      fact: `Card statements ${g.currency.toUpperCase()} ${missingMonthsText(g)}`,
      line:
        `${missingMonthsText(g)}: no card statement in ${g.currency.toUpperCase()} on file` +
        (g.known_from > g.from_day ? `; what the card owes is not known from ${g.from_day} until ${g.known_from}, and no total counts it.` : "."),
      recent: documentLateIsRecent("cc_statement", g.last_missing_month, today),
    })),
  ];
}

/** Raises or ends the account's condition by what is missing of its history. */
function reportHistoryGaps(accountId: number, dbHandle: Database = db): void {
  const missing = missingHistory(accountId, dbHandle);
  const key = historyGapsConditionKey(accountId);
  if (missing.length === 0) {
    resolveAppMessages(key);
    return;
  }
  const account = dbHandle.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string } | undefined;
  if (account == null) throw new Error(`history gaps: account ${accountId} not found`);
  const known = conditionFactsHeld(key);
  const newRecent = missing.some((m) => m.recent && !known.has(m.fact));
  // A recent month joining an open condition that was only listed is news: an open row is edited in place, unread by nobody.
  if (newRecent && hasOpenAppMessage(key)) resolveAppMessages(key);
  raiseConditionOnce(
    key,
    TITLE,
    `«${account.name}» has ${missing.length === 1 ? "a stretch" : `${missing.length} stretches`} of history with no document on file. ` +
      `Everything after each is imported; the movements of that time are not on file. ` +
      `Importing a missing statement (the bank's site, or an upload on the account's page) fills it.\n` +
      missing.map((m) => m.line).join("\n"),
    { facts: missing.map((m) => m.fact), read: !newRecent }
  );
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

/** Every account's missing history worked out and reported (each night and at boot); returns how many accounts have some. */
export function settleHistoryGaps(): number {
  return db.transaction(() => {
    const cards = listCreditCardMasterAccountIds();
    for (const id of cards) settleCardStatementGaps(id);
    settleAccountEarlyHistory();
    const accounts = db
      .prepare(
        `SELECT account_id FROM bank_history_gaps WHERE closed_at IS NULL UNION SELECT account_id FROM card_statement_gaps
         UNION SELECT account_id FROM account_early_history
         UNION SELECT CAST(substr(condition_key, length('history-gaps:') + 1) AS INTEGER) FROM app_messages
           WHERE resolved_at IS NULL AND condition_key LIKE 'history-gaps:%'
         UNION SELECT CAST(substr(condition_key, length('history-gaps:') + 1) AS INTEGER) FROM condition_facts WHERE condition_key LIKE 'history-gaps:%'`
      )
      .pluck()
      .all() as number[];
    let missing = 0;
    for (const id of accounts) {
      // The condition of an account that is gone has nobody else to end it.
      if (db.prepare(`SELECT 1 FROM accounts WHERE id = ?`).get(id) == null) resolveAppMessages(historyGapsConditionKey(id));
      else {
        reportHistoryGaps(id);
        if (hasMissingHistory(id)) missing += 1;
      }
    }
    return missing;
  })();
}

const hasMissingHistory = (accountId: number): boolean => missingHistory(accountId, db).length > 0;
