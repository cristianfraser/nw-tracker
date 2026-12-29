/**
 * The purchases a refund may pay back, and where each one counts as spending (`refundPlacement.ts`
 * puts the refund in the same places). A purchase is every line of it: a one-shot charge, its pieces,
 * a plan's whole price («Total») and its cuotas («Por cuota»), the slices of a purchase whose
 * facturado was financed. Lines are gathered by their purchase key (a piece under its line's, a slice
 * under the line it slices), then under the flow of the line that stands for the purchase, which is
 * the flow a link names.
 */
import type { Money } from "nw-tracker-contracts/dto/flows";
import { isCcExpenseTotalsExcludedSlug, isInstallmentCuotaZeroLine } from "./ccExpenseCategories.js";
import { gastosSumMonthForLine, type CcInstallmentGastosMode } from "./ccExpensePeriodMonth.js";
import { roundToCurrency } from "./displayUnits.js";
import { splittableMortgageLinkOf } from "./expenseDepositLinks.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { expenseKeyParts } from "./flows/flowKeyResolve.js";
import { lineAmount, lineValueIn } from "./lineMoney.js";

type Line = FlowCcExpenseLineRow;

export type RefundPurchase = {
  /** The flow a link names. */
  flow_id: number;
  /** The line that stands for the purchase: the whole line, or the one its pieces leave. */
  line: Line;
  /** Every line of it. */
  lines: Line[];
  /** What it cost as spending, in its own currency. */
  amount: Money;
  day: string;
  /**
   * The lines that count it in each installment mode (the same lines for a plain purchase). What is left of a purchase
   * in pieces may be no spending of the person's («no cuenta»): a refund dealt there would leave the totals.
   */
  places: Record<CcInstallmentGastosMode, Line[]>;
  /** The share of the cost (0–1) the bank's own refunds paid back: an annulment, a prepaid plan's credit note. */
  bankRefunded: number;
  /** It pays a mortgage: only its interest is spending, so no refund can follow it. */
  mortgage: boolean;
};

export type RefundPurchaseIndex = {
  byFlow: ReadonlyMap<number, RefundPurchase>;
  /** A plan's purchase, by plan: what a one-shot line the plan took over reads as. */
  byPlan: ReadonlyMap<number, RefundPurchase>;
};

export function lineDay(l: Pick<Line, "purchase_on" | "occurred_on">): string {
  return l.purchase_on ?? l.occurred_on;
}

/** The key a line's purchase goes by, or null for a line that is no purchase's (a refund, a deposit's portion). */
function purchaseGroupKey(l: Line): string | null {
  if (l.source !== "cc" && l.source !== "checking") return null;
  if (l.nota_credito_role === "annulled_purchase" || l.annulled != null) return null;
  if (!(lineAmount(l).value > 0)) return null;
  const key = l.slice_of_purchase_key ?? l.purchase_key;
  const parts = expenseKeyParts(key);
  if (parts != null && parts.portion !== "gastos") return null;
  return `${l.source}|${l.account_id}|${parts?.flowKey ?? key}`;
}

function standsForPurchase(l: Line): boolean {
  return l.slice_of_purchase_key == null && l.flow_id != null && (l.line_role === "purchase" || l.line_role === "installment_purchase_total");
}

function placesIn(lines: readonly Line[], mode: CcInstallmentGastosMode): Line[] {
  const places = lines.filter((l) => gastosSumMonthForLine(l, mode) !== "" && !isInstallmentCuotaZeroLine(l));
  const spending = places.filter((l) => !isCcExpenseTotalsExcludedSlug(l.category_slug));
  return spending.length > 0 ? spending : places;
}

export function refundPurchaseIndex(lines: readonly Line[]): RefundPurchaseIndex {
  const byKey = new Map<string, Line[]>();
  for (const l of lines) {
    const key = purchaseGroupKey(l);
    if (key == null) continue;
    const group = byKey.get(key);
    if (group) group.push(l);
    else byKey.set(key, [l]);
  }
  const groups = new Map<number, Line[]>();
  for (const group of byKey.values()) {
    const flow = group.find(standsForPurchase)?.flow_id;
    if (flow == null) continue;
    const same = groups.get(flow);
    if (same) same.push(...group);
    else groups.set(flow, [...group]);
  }

  const byFlow = new Map<number, RefundPurchase>();
  const byPlan = new Map<number, RefundPurchase>();
  const byLine = new Map<string, RefundPurchase>();
  for (const [flowId, group] of groups) {
    const standing = group.filter(standsForPurchase);
    const line = standing.find((l) => l.piece_seq == null) ?? standing[0]!;
    const places = { total: placesIn(group, "total"), split: placesIn(group, "split") };
    // A plan that financed a facturado counts nowhere: the purchases it paid for do.
    const costed = places.total.length > 0 ? places.total : places.split;
    if (costed.length === 0) continue;
    const currency = lineAmount(line).currency;
    let cost = 0;
    for (const l of costed) {
      if (lineAmount(l).currency !== currency) throw new Error(`purchase flow ${flowId} has lines in two currencies`);
      cost += lineAmount(l).value;
    }
    const purchase: RefundPurchase = {
      flow_id: flowId,
      line,
      lines: group,
      amount: { value: roundToCurrency(cost, currency), currency },
      day: lineDay(line),
      places,
      bankRefunded: 0,
      mortgage: group.some((l) => splittableMortgageLinkOf(l) != null),
    };
    byFlow.set(flowId, purchase);
    byLine.set(`${line.account_id}|${line.statement_line_id}`, purchase);
    if (line.line_role === "installment_purchase_total" && line.installment_purchase_id != null) {
      byPlan.set(line.installment_purchase_id, purchase);
    }
  }
  for (const l of lines) {
    if (l.source !== "cc" || l.refund_of == null || l.refund_of.manual === true) continue;
    const purchase = byLine.get(`${l.account_id}|${l.refund_of.line_id}`);
    if (!purchase) continue;
    const back = lineValueIn(l, purchase.amount.currency);
    if (back == null) throw new Error(`refund line ${l.statement_line_id} has no value in ${purchase.amount.currency}`);
    purchase.bankRefunded = Math.min(1, purchase.bankRefunded - back / purchase.amount.value);
  }
  return { byFlow, byPlan };
}
