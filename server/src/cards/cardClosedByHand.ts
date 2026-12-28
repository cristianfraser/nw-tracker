/**
 * A person's «this card was closed on <day>» (`card_closed_marks`, migration 605), for a card whose statements stopped while
 * it owed and that no payment on file settles. It owes nothing from that day (`cardOwesNothingFrom`), until it is undone or a
 * later document of the card or payment to it contradicts it: that counts then, and `card-closed-contradicted:<account>` says so
 * until the mark is undone or moved.
 */
import type { CardClosingDto } from "nw-tracker-contracts/dto/creditCard";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "../appMessages.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { cardClosedMark, cardPaidInFullRows } from "./cardClosings.js";
import { cardOwedUnknownWhy, cardPaidInFull, closingContradictedOn, statementsStopped } from "./cardDebtKnown.js";

const KEY_PREFIX = "card-closed-contradicted:";
export const cardClosedContradictedKey = (accountId: number): string => `${KEY_PREFIX}${accountId}`;
export const CARD_CLOSED_CONTRADICTED_TITLE = "A card marked as closed went on after that day";

/** Whether a person may say the card was closed: its debt is unknown because its statements stopped. */
function mayBeMarkedClosed(accountId: number): boolean {
  const why = cardOwedUnknownWhy(accountId, chileCalendarTodayYmd());
  return why != null && "first_missing_month" in why && statementsStopped(accountId) != null;
}

/** What the card's page offers: the mark on file, or the question while it may be answered; null otherwise. */
export function cardClosingDto(accountId: number): CardClosingDto | null {
  const closed_on = cardClosedMark(accountId);
  if (closed_on != null) return { closed_on, contradicted_on: closingContradictedOn(accountId, closed_on) };
  return mayBeMarkedClosed(accountId) ? { closed_on: null, contradicted_on: null } : null;
}

/** Writes the mark, or takes it back with null. */
export function markCardClosed(accountId: number, closedOn: string | null): void {
  db.transaction(() => {
    if (closedOn == null) db.prepare(`DELETE FROM card_closed_marks WHERE account_id = ?`).run(accountId);
    else {
      if (cardClosedMark(accountId) == null && !mayBeMarkedClosed(accountId)) {
        throw new InputError("only a card whose statements stopped while it owed can be marked as closed", 409);
      }
      if (closedOn > chileCalendarTodayYmd()) throw new InputError("the day the card was closed cannot be in the future");
      const later = closingContradictedOn(accountId, closedOn);
      if (later != null) throw new InputError(`the card has a statement, a charge or a payment of ${later}, after that day`);
      db.prepare(`INSERT INTO card_closed_marks (account_id, closed_on) VALUES (?, ?) ON CONFLICT (account_id) DO UPDATE SET closed_on = excluded.closed_on`).run(accountId, closedOn);
    }
    reportCardClosedContradicted(accountId);
  })();
}

function reportCardClosedContradicted(accountId: number): void {
  const key = cardClosedContradictedKey(accountId);
  const closedOn = cardClosedMark(accountId);
  const later = closedOn == null ? null : closingContradictedOn(accountId, closedOn);
  db.prepare(`UPDATE card_closed_marks SET contradicted_on = ? WHERE account_id = ? AND contradicted_on IS NOT ?`).run(later, accountId, later);
  if (later == null) {
    resolveAppMessages(key);
    return;
  }
  const { name } = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string };
  raiseConditionOnce(
    key,
    CARD_CLOSED_CONTRADICTED_TITLE,
    `«${name}» was marked as closed on ${closedOn}, and it went on after that: it has a statement, a charge or a payment of ${later}. ` +
      `That counts and the mark does not. On the card's page, undo the mark, or give the day the card was really closed.`,
    { facts: [`${closedOn} ${later}`] }
  );
}

/** The stored payments in full of every card, brought to what its documents and payments say. */
function settleCardsPaidInFull(): void {
  for (const id of listCreditCardMasterAccountIds()) {
    const rows = cardPaidInFull(id);
    if (JSON.stringify(rows) === JSON.stringify(cardPaidInFullRows(id))) continue;
    db.prepare(`DELETE FROM card_paid_in_full WHERE account_id = ?`).run(id);
    for (const r of rows) db.prepare(`INSERT INTO card_paid_in_full (account_id, currency, paid_on) VALUES (?, ?, ?)`).run(id, r.currency, r.paid_on);
  }
}

/** What ends a stopped card's debt, judged again for every card: after a card write, after movements are written (with the expense links), at boot and each night. */
export function settleCardClosings(): void {
  db.transaction(() => {
    settleCardsPaidInFull();
    const marked = db.prepare(`SELECT account_id FROM card_closed_marks`).pluck().all() as number[];
    // The condition of a card whose mark is gone with its account has nobody else to end it.
    const told = [...openAppMessageKeys(KEY_PREFIX), ...acknowledgedConditionKeys(KEY_PREFIX)].map((k) => Number(k.slice(KEY_PREFIX.length)));
    for (const id of new Set([...marked, ...told])) reportCardClosedContradicted(id);
  })();
}
