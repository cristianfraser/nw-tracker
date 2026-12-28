/**
 * The payment that settled a card whose statements stopped while it owed: per currency, the one transfer to the card since
 * its last statement that no document bills, when it equals all the card owed after that statement, cuotas to come
 * included. Which arrived first, the payment or the statement, changes nothing.
 *
 * Only a transfer counts, since it names the card. A checking debit whose text pays «a card» names none: that it is not
 * another card's could only be told from the documents of every other card, those missing or never read included. It
 * settles nothing until a receipt, a card's document or a person makes it the card's transfer; until then the person can
 * say the card was closed (`cardClosedByHand.ts`).
 */
import { sameCoin } from "../matching/money.js";
import { pairCardPayments } from "./cardPaymentPairing.js";
import { cardPaymentEvidence, cardPaymentsOnFile } from "./cardPaymentsOnFile.js";

/** The day `owed` of `currency`, all the card owed after its last statement of `close`, was paid; null unless the one payment since did. */
export function paidAllOwedOn(accountId: number, close: string, currency: string, owed: number): string | null {
  if (owed <= 0) return null;
  const { left } = pairCardPayments(cardPaymentsOnFile(accountId, null), cardPaymentEvidence(accountId));
  const since = [...left].filter((p) => p.currency === currency && p.paid_on > close);
  return since.length === 1 && sameCoin(since[0]!.amount, owed, currency) ? since[0]!.paid_on : null;
}
