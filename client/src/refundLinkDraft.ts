import type { RefundLinkPut } from "nw-tracker-contracts/requests/flows";
import type { Money } from "nw-tracker-contracts/dto/flows";
import { amountFitsCoin, currencyFormatInfo, formatMoney, formatNumberInput, parseNumberInput } from "./format";
import i18n, { shownNameText } from "./i18n";
import type { RefundCandidate, RefundCandidatesResponse } from "./types";

/** The refund a link hangs off, as the API names it. */
export type RefundLineRef = Pick<RefundLinkPut, "source" | "account_id" | "line_id">;

/** A purchase ticked in the picker, and the part typed for it (empty: the server deals it). */
export type RefundChoice = { purchase: RefundCandidate; part: string };

/** What the picker opens with: the purchases linked now, and the parts a person had said. */
export function linkedChoices(linked: RefundCandidatesResponse["linked"]): RefundChoice[] {
  return linked.map((l) => ({ purchase: l, part: l.stated ? formatNumberInput(l.part.value) : "" }));
}

export function toggleChoice(choices: readonly RefundChoice[], purchase: RefundCandidate): RefundChoice[] {
  const left = choices.filter((c) => c.purchase.flow_id !== purchase.flow_id);
  return left.length < choices.length ? left : [...choices, { purchase, part: "" }];
}

const REFUND_KEY = "expenses.creditCard.lineRow.refund";

/**
 * The purchases to send, or why they cannot be (`message`): a part that is no amount of its currency, more than what is left of its
 * purchase or of the refund (`whole`), or nothing left for a purchase without one. The server refuses the same.
 */
export function refundLinkPurchases(
  choices: readonly RefundChoice[],
  whole: Money
): { ok: true; purchases: RefundLinkPut["purchases"] } | { ok: false; message: string } {
  const purchases: RefundLinkPut["purchases"] = [];
  let left = whole.value;
  for (const { purchase, part } of choices) {
    const amount = parseNumberInput(part);
    if (!amount.ok) return amount;
    if (amount.value != null && !(amount.value > 0 && amountFitsCoin(amount.value, currencyFormatInfo(whole.currency).minorDigits))) {
      return { ok: false, message: i18n.t("expenses.creditCard.manualExpense.amountInvalid") };
    }
    if (amount.value != null && amount.value > purchase.refundable.value) {
      return { ok: false, message: i18n.t(`${REFUND_KEY}.partTooBig`, { name: shownNameText(purchase.name), amount: formatMoney(purchase.refundable) }) };
    }
    left -= amount.value ?? 0;
    purchases.push({ flow_id: purchase.flow_id, amount: amount.value });
  }
  // Sums of cents carry float noise, far below any coin.
  if (left < -1e-6) return { ok: false, message: i18n.t(`${REFUND_KEY}.partsTooBig`, { amount: formatMoney(whole) }) };
  const without = choices[purchases.findIndex((p) => p.amount == null)];
  if (without && left < 1e-6) return { ok: false, message: i18n.t(`${REFUND_KEY}.nothingLeft`, { name: shownNameText(without.purchase.name) }) };
  return { ok: true, purchases };
}
