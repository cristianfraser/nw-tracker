/**
 * Refunds a person linked to the purchases they pay back (`card_refund_links`): a card credit the bank
 * printed with no reference to its purchase, or a checking deposit marked as a refund of spending
 * (`checkingExpenseRefunds.ts`). A link names flows, and both ends hold their flow, so a re-import that
 * rewrites a row keeps it. This step reads the links, deals each refund over its purchases and hangs its
 * parts from it (`refundPlacement.ts`). Nothing is linked without the person: a card credit with exactly one
 * candidate under its own merchant only carries it as `refund_suggestion`, for one confirm.
 *
 * A purchase a cuota plan later took over (its line stays on file, superseded:
 * `oneShotLinesSupersededByPlans`) reads as that plan's. A link whose purchase no line stands for any more, a
 * card credit's on another card, or a mortgage payment's shows on the refund as broken
 * (`refund_link_broken`) for the person to undo, and its part counts in the refund's own month.
 */
import { db } from "./db.js";
import { findLines, oneShotLinesSupersededByPlans } from "./cards/purchases.js";
import type { ExpenseLineFinished, ExpenseLineShaped, FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { movementOn } from "./expenseLineDay.js";
import { lineAmount } from "./lineMoney.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { countsAsSpending } from "./gastosMesCounting.js";
import { allocateRefunds, placeRefund, refundedLines, type AskedPart } from "./refundPlacement.js";
import { lineDay, refundPurchaseIndex, type RefundPurchase, type RefundPurchaseIndex } from "./refundPurchaseIndex.js";

/** How far before a card credit its purchase may be (a return or a price correction weeks later). */
export const REFUND_CANDIDATE_WINDOW_DAYS = 120;

type Line = FlowCcExpenseLineRow;

/** Letters and digits of a merchant, upper case: «HOME STORE.CL (T)» → «HOMESTORECLT». */
function merchantStem(l: Pick<Line, "merchant_key">): string {
  return (l.merchant_key ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Same merchant: one stem holds the other (the bank cuts names, and a store's section prefixes its
 * own: «GARDEN ACME.CL» is Acme's), at five letters at least.
 */
export function sameMerchant(a: Pick<Line, "merchant_key">, b: Pick<Line, "merchant_key">): boolean {
  const x = merchantStem(a);
  const y = merchantStem(b);
  if (x.length < 5 || y.length < 5) return false;
  return x.includes(y) || y.includes(x);
}

/** A refund a person can name purchases for: a card credit no document pairs, or a deposit marked as a refund. */
export function isLinkableRefund(
  l: Pick<Line, "source" | "card_refund" | "checking_refund" | "statement_line_id" | "flow_id"> & {
    amount?: Line["amount"];
    refund_of?: { manual?: true };
  }
): boolean {
  return (
    ((l.source === "cc" && l.card_refund === true) || (l.source === "checking" && l.checking_refund === true)) &&
    l.statement_line_id > 0 &&
    l.flow_id != null &&
    lineAmount(l).value < 0 &&
    (l.refund_of == null || l.refund_of.manual === true)
  );
}

/** Whether a refund's link to the purchase stands: a card credit's is its own card's, and no refund follows a mortgage payment. */
function linkStands(refund: Line, p: RefundPurchase): boolean {
  return !p.mortgage && p.flow_id !== refund.flow_id && (refund.source !== "cc" || (p.line.source === "cc" && p.line.account_id === refund.account_id));
}

/** The purchases a person may link the refund to: spending of any day up to the refund's. */
export function linkablePurchases(index: RefundPurchaseIndex, refund: Line): RefundPurchase[] {
  const day = lineDay(refund);
  return [...index.byFlow.values()].filter(
    (p) =>
      linkStands(refund, p) &&
      p.day <= day &&
      (refund.source !== "cc" || p.amount.currency === lineAmount(refund).currency)
  );
}

/**
 * The one purchase to propose for a card credit, or null: of its own merchant, worth at least the credit, bought at
 * most {@link REFUND_CANDIDATE_WINDOW_DAYS} before it, and the only such one. A deposit gets no proposal:
 * the bank's text names who paid, not the shop.
 */
function suggestedPurchase(index: RefundPurchaseIndex, refund: Line, left: (p: RefundPurchase) => number): RefundPurchase | null {
  if (refund.source !== "cc") return null;
  const worth = -lineAmount(refund).value;
  const from = chileCalendarAddDays(lineDay(refund), -REFUND_CANDIDATE_WINDOW_DAYS);
  const fits = linkablePurchases(index, refund).filter((p) => p.day >= from && p.amount.value >= worth && sameMerchant(p.line, refund));
  const [only] = fits;
  return fits.length === 1 && only!.amount.value * left(only!) >= worth ? only! : null;
}

/** A stored link: the purchase and the part the person said, in the refund's coins (null = not said). */
export type StoredRefundLink = { purchase_flow_id: number; amount_minor: number | null; currency: string | null };

/** The stored links by refund flow, in the order the refunds were linked. */
export function loadRefundLinks(): Map<number, StoredRefundLink[]> {
  const rows = db
    .prepare(
      `SELECT flow_id, purchase_flow_id, amount_minor, currency FROM card_refund_links
       ORDER BY MIN(created_at) OVER (PARTITION BY flow_id), flow_id, purchase_flow_id`
    )
    .all() as (StoredRefundLink & { flow_id: number })[];
  const out = new Map<number, StoredRefundLink[]>();
  for (const { flow_id, ...link } of rows) {
    const links = out.get(flow_id);
    if (links) links.push(link);
    else out.set(flow_id, [link]);
  }
  return out;
}

/**
 * The plan that took over a purchase flow no line carries (its one-shot line stays on file,
 * superseded), or null when nothing did.
 */
export type SupersedingPlan = (purchaseFlowId: number) => number | null;

export function supersedingPlanFromDb(): SupersedingPlan {
  const supersededByAccount = new Map<number, ReturnType<typeof oneShotLinesSupersededByPlans>>();
  return (purchaseFlowId) => {
    for (const line of findLines({ flowId: purchaseFlowId })) {
      let superseded = supersededByAccount.get(line.account_id);
      if (!superseded) {
        superseded = oneShotLinesSupersededByPlans(line.account_id);
        supersededByAccount.set(line.account_id, superseded);
      }
      const plan = superseded.get(line.line_id);
      if (plan) return plan.id;
    }
    return null;
  };
}

/** Each linked refund with the purchases its links find among the lines, in the order they were linked. */
export function askedRefunds(
  lines: readonly Line[],
  index: RefundPurchaseIndex,
  links: ReadonlyMap<number, readonly StoredRefundLink[]>,
  supersedingPlan: SupersedingPlan
): { refund: Line; links: AskedPart[] }[] {
  if (links.size === 0) return [];
  const refundByFlow = new Map<number, Line>();
  for (const l of lines) {
    if (!isLinkableRefund(l) || !links.has(l.flow_id!)) continue;
    if (refundByFlow.has(l.flow_id!)) throw new Error(`flow ${l.flow_id} is two refund lines`);
    refundByFlow.set(l.flow_id!, l);
  }
  const purchaseOf = (flow: number): RefundPurchase | null => {
    const own = index.byFlow.get(flow);
    if (own) return own;
    const plan = supersedingPlan(flow);
    return (plan != null ? index.byPlan.get(plan) : undefined) ?? null;
  };
  return [...links].flatMap(([flow, stored]) => {
    const refund = refundByFlow.get(flow);
    // Filed outside spending, it has none to move: its links wait until it is filed back.
    if (!refund || !countsAsSpending(refund)) return [];
    const { currency } = lineAmount(refund);
    return {
      refund,
      links: stored.map((l): AskedPart => {
        if (l.currency != null && l.currency !== currency) throw new Error(`refund flow ${flow} is in ${currency}, its link's part in ${l.currency}`);
        const purchase = purchaseOf(l.purchase_flow_id);
        return { purchase: purchase && linkStands(refund, purchase) ? purchase : null, statedCoins: l.amount_minor };
      }),
    };
  });
}

/**
 * Pipeline step, the last one (the parts copy the finished lines): a linked refund names its purchases and carries
 * its spending lines, the purchase says what came back of it, and an unlinked card credit may carry a suggestion.
 */
export function withRefundPurchases(
  lines: readonly ExpenseLineShaped[],
  links: ReadonlyMap<number, readonly StoredRefundLink[]> = loadRefundLinks(),
  supersedingPlan: SupersedingPlan = supersedingPlanFromDb(),
  today: string = chileCalendarTodayYmd()
): ExpenseLineFinished[] {
  if (!lines.some((l) => isLinkableRefund(l))) return [...lines];
  const index = refundPurchaseIndex(lines);
  const { allocations, outstanding } = allocateRefunds(askedRefunds(lines, index, links, supersedingPlan));
  const dated = allocations.map((allocation) => ({ allocation, receivedOn: movementOn(allocation.refund, today) }));
  const placed = new Map(dated.map(({ allocation, receivedOn }) => [allocation.refund, placeRefund(allocation, receivedOn)]));
  const refunded = refundedLines(dated);
  return lines.map((l) => {
    const refund = placed.get(l);
    // `placeRefund` copies the finished line and adds this step's fields.
    if (refund) return refund as ExpenseLineFinished;
    const back = refunded.get(l);
    if (back) return { ...l, refunded: back };
    if (isLinkableRefund(l) && !countsAsSpending(l)) return links.has(l.flow_id!) ? { ...l, refund_links_paused: true } : l;
    const suggested = isLinkableRefund(l) && l.refund_of == null ? suggestedPurchase(index, l, outstanding) : null;
    if (!suggested) return l;
    const purchase = suggested.line;
    return {
      ...l,
      refund_suggestion: {
        flow_id: suggested.flow_id,
        purchase_date: suggested.day,
        amount: suggested.amount,
        merchant: purchase.merchant,
        ...(purchase.display_merchant != null ? { display_merchant: purchase.display_merchant } : {}),
        ...(purchase.payment_name != null ? { payment_name: purchase.payment_name } : {}),
      },
    };
  });
}
