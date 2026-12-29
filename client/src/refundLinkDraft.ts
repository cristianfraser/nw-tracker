import type { RefundLinkPut } from "nw-tracker-contracts/requests/flows";
import { formatNumberInput, parseNumberInput } from "./format";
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

/** The purchases to send, or the first part that is no amount (`message`). What fits is the server's to say. */
export function refundLinkPurchases(
  choices: readonly RefundChoice[]
): { ok: true; purchases: RefundLinkPut["purchases"] } | { ok: false; message: string } {
  const purchases: RefundLinkPut["purchases"] = [];
  for (const { purchase, part } of choices) {
    const amount = parseNumberInput(part);
    if (!amount.ok) return amount;
    purchases.push({ flow_id: purchase.flow_id, amount: amount.value });
  }
  return { ok: true, purchases };
}
