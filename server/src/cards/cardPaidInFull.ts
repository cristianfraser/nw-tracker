/**
 * The bank payment that settled a card whose statements stopped while it owed (`card_paid_in_full`, migration 605), worked
 * out again from what is on file after every card write, every pairing of card payments and each night: which arrived first,
 * the payment or the statement, changes nothing.
 *
 * Per currency, the payment equals all the card owed after its last statement, cuotas to come included, and is the only one
 * on file since. It is either a transfer to the card no document bills, or a checking debit in pesos whose text pays a card
 * and that no card's document answers for. The debit names no card, so it counts only when this is the one card it can have
 * paid ({@link anotherCardClaims}). The payment is held against the balance by `pairCardPayments`, as one of a statement
 * that prints no day. A debit is paired with nothing here: it stays a debit until a document of a card states the payment.
 */
import { dayWithinWindow } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { cardPaymentDebitsNotPaired } from "../ccPaymentMirrors.js";
import { isListingSourceKind } from "../ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "../ccStatementsDb.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { db } from "../db.js";
import { HOME_CURRENCY, roundToCurrency } from "../displayUnits.js";
import { sameCoin } from "../matching/money.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { cardPaidInFullRows, type CardPaidInFull } from "./cardClosings.js";
import { cardEvidenceDaysAfter, lastStatementClose, owedAfterLastBill, statementsStopped } from "./cardDebtKnown.js";
import { pairCardPayments, type CardPaymentMade } from "./cardPaymentPairing.js";
import { cardPaymentEvidence, cardPaymentsOnFile } from "./cardPaymentsOnFile.js";

type Payment = CardPaymentMade & { settled: boolean };

/** Whether a checking debit of `amount` pesos on `day` can have paid something else than `accountId`'s balance after its last bill. */
function anotherCardClaims(accountId: number, amount: number, day: string): boolean {
  const same = (a: number | null | undefined): boolean => a != null && sameCoin(a, amount, HOME_CURRENCY);
  return listCreditCardMasterAccountIds().some((id) => {
    // A payment a card's document states near that day, this card's own before its last close included.
    if (cardPaymentEvidence(id).some((e) => e.currency === HOME_CURRENCY && same(e.amount) && dayWithinWindow(day, e.date, MATCH_WINDOWS.payment_mirror))) return true;
    if (id === accountId) return false;
    const bill = listCcStatementsForAccount(id)
      .filter((st) => st.currency === HOME_CURRENCY && !isListingSourceKind(st.source_kind) && st.statement_date_iso <= day)
      .reduce<{ statement_date_iso: string; monto_facturado: number | null; deuda_total: number | null } | null>(
        (last, st) => (last == null || st.statement_date_iso > last.statement_date_iso ? st : last),
        null
      );
    return same(bill?.monto_facturado) || same(bill?.deuda_total) || (statementsStopped(id) != null && same(owedAfterLastBill(id)?.[HOME_CURRENCY]));
  });
}

/** The day `owed` of `currency`, all the card owed after its last statement of `close`, was paid; null unless one payment on file did. */
function paidOn(accountId: number, close: string, currency: string, owed: number): string | null {
  // A charge or a payment its documents date after the close: what was owed is not what the statement left.
  if (owed <= 0 || cardEvidenceDaysAfter(accountId, close, currency).length > 0) return null;
  const { left } = pairCardPayments(cardPaymentsOnFile(accountId, null), cardPaymentEvidence(accountId));
  const transfers: Payment[] = [...left].filter((p) => p.currency === currency && p.paid_on > close);
  const debits: Payment[] =
    currency !== HOME_CURRENCY
      ? []
      : cardPaymentDebitsNotPaired()
          .filter((d) => d.occurred_on > close && sameCoin(d.amount, owed, currency))
          .map((d) => ({ currency, amount: d.amount, paid_on: d.occurred_on, settled: true }));
  const payments = [...transfers, ...debits];
  const { held } = pairCardPayments(payments, [
    { kind: "header", line_id: null, statement_id: null, currency, amount: owed, from: addDaysIso(close, 1), date: chileCalendarTodayYmd() },
  ]);
  const [payment] = held.keys();
  if (payment == null || payments.length !== 1) return null;
  return debits.length > 0 && anotherCardClaims(accountId, owed, payment.paid_on) ? null : payment.paid_on;
}

function paidInFull(accountId: number): CardPaidInFull[] {
  if (statementsStopped(accountId) == null) return [];
  const close = lastStatementClose(accountId);
  if (close == null) return [];
  return Object.entries(owedAfterLastBill(accountId) ?? {})
    .filter(([currency, owed]) => roundToCurrency(owed, currency) !== 0)
    .flatMap(([currency, owed]) => {
      const paid_on = paidOn(accountId, close, currency, owed);
      return paid_on == null ? [] : [{ currency, paid_on }];
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Every card's payments in full again: a document of one card can claim the debit another one was settled by. */
export function settleCardsPaidInFull(): void {
  db.transaction(() => {
    for (const id of listCreditCardMasterAccountIds()) {
      const rows = paidInFull(id);
      if (JSON.stringify(rows) === JSON.stringify(cardPaidInFullRows(id))) continue;
      db.prepare(`DELETE FROM card_paid_in_full WHERE account_id = ?`).run(id);
      for (const r of rows) db.prepare(`INSERT INTO card_paid_in_full (account_id, currency, paid_on) VALUES (?, ?, ?)`).run(id, r.currency, r.paid_on);
    }
  })();
}
