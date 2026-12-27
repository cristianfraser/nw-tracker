/**
 * Finds the accounts whose history before their first document is missing (`account_early_history`).
 *
 * A first statement that prints a balance is no proof by itself, or every account would carry the mark. What proves it:
 *  - a bank line that names the account on a day before its first document, with no other side on file. Of the accounts
 *    the line may mean, one whose documents answer for those days is ruled out (they would list it) and one in a
 *    statement gap is where the line went; of the rest, the one whose documents start first is it;
 *  - a bank line that pays a card, on a day no card's documents answer for: the card whose documents start first;
 *  - a card's own statements in another currency, a billing month or more before the first in its billing one.
 * A deposit whose own document names no paying account proves nothing about any one of them.
 *
 * Derived from what is on file and nothing else, so any arrival order ends the same. Worked out every night and at
 * boot; a document that reaches back past an account's mark has it worked out at once (`reportHistoryGapsAfterImport`,
 * `historyGapCondition.ts`).
 */
import { accountEarlyHistory, type AccountEarlyHistory } from "./accountEarlyHistory.js";
import { accountKinds } from "./accountKindNames.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { cardDaysOnFile, daysOnFileReader, inStatementGap, mayHavePaidCardNotHeld } from "./ownMoneyOtherSide.js";
import { ownMoneyMoves } from "./ownMoneyPairing.js";
import { ownRecordMissingBeforeDay } from "./positionOpeningView.js";

function wantedEarlyHistory(): Map<number, AccountEarlyHistory> {
  const out = new Map<number, AccountEarlyHistory>();
  const add = (accountId: number, before_day: string, day: string) => {
    // A position, a broker's cash or a goal states its own missing history.
    if (ownRecordMissingBeforeDay(accountId) != null) return;
    const known = out.get(accountId);
    out.set(accountId, { before_day, first_evidence_day: known != null && known.first_evidence_day < day ? known.first_evidence_day : day });
  };
  const onFile = daysOnFileReader();
  for (const move of ownMoneyMoves(accountKinds(db)).alone) {
    if (!move.names_account || move.for_a_person) continue;
    const open = move.others.filter((id) => !onFile(id).cover(move.from, move.to));
    if (open.some((id) => inStatementGap(id, move.from, move.to))) continue;
    // A payment's text names no card: one that the statements of a card on file would list, and do not, may have paid a card the app does not hold.
    if (mayHavePaidCardNotHeld(move.family, move.others, open)) continue;
    const later = open
      .flatMap((id) => {
        const first = onFile(id).first;
        return first != null && first > move.from ? [{ id, first }] : [];
      })
      .sort((a, b) => a.first.localeCompare(b.first) || a.id - b.id);
    // One whose documents start within the days the line may be on is where it is as likely as not: no proof of another.
    if (later[0] != null && later[0].first > move.day) add(later[0].id, later[0].first, move.day);
  }
  for (const id of listCreditCardMasterAccountIds()) {
    const frame = cardBillingCurrency(id);
    const first = cardDaysOnFile(id, frame).first;
    if (first == null) continue;
    const others = db.prepare(`SELECT DISTINCT currency FROM cc_statements WHERE account_id = ? AND currency <> ? AND source_kind NOT LIKE 'listing%'`).pluck().all(id, frame) as string[];
    for (const currency of others) {
      const other = cardDaysOnFile(id, currency).first;
      if (other != null && other.slice(0, 7) < first.slice(0, 7)) add(id, first, other);
    }
  }
  return out;
}

/** Brings `account_early_history` to what is on file; returns the accounts whose row changed. */
export function settleAccountEarlyHistory(): number[] {
  const wanted = wantedEarlyHistory();
  const stored = db.prepare(`SELECT account_id FROM account_early_history`).pluck().all() as number[];
  const changed: number[] = [];
  for (const id of stored) {
    if (wanted.has(id)) continue;
    db.prepare(`DELETE FROM account_early_history WHERE account_id = ?`).run(id);
    changed.push(id);
  }
  for (const [id, w] of wanted) {
    const known = accountEarlyHistory(id);
    if (known?.before_day === w.before_day && known.first_evidence_day === w.first_evidence_day) continue;
    db.prepare(
      `INSERT INTO account_early_history (account_id, before_day, first_evidence_day) VALUES (?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET before_day = excluded.before_day, first_evidence_day = excluded.first_evidence_day`
    ).run(id, w.before_day, w.first_evidence_day);
    changed.push(id);
  }
  return changed;
}
