/**
 * The last step of the expense-line read pipeline (docs/untangle-plan.md F12): what the client
 * used to derive from a line, sent with it — whether it is an abono, whether it waits on a
 * category, and which controls its row offers. The client picks these fields; it keeps no copy of
 * the rules.
 */
import type { FlowCcExpenseLineRow, Money } from "nw-tracker-contracts/dto/flows";
import { lineAmount } from "./lineMoney.js";

/**
 * The line this step reads: a finished line, wire or server-side (the server's carries the
 * builder fields beside its money). Its sign is its money's (`lineAmount`), the same in every unit.
 */
/** The fields the shape rules read: a line before the wire seam names it (`name` is the wire's). */
export type ShapeLine = Omit<FlowCcExpenseLineRow, "amount" | "converted" | "value_clp" | "name" | "name_detail" | "refund_of" | "refund_suggestion" | "refund_purchases"> & { amount?: Money };

/**
 * The gastos rules a line's shape is read from, passed in by the pipeline (`flowsExpenses.ts`):
 * they live in modules that import the pipeline, so this step takes them instead of importing them.
 */
export type ExpenseLineShapeRules = {
  isGastosRefundLine: (line: ShapeLine) => boolean;
  /** A refund the user can name (or un-name) the purchases of (`cardRefundLinks.ts`). */
  isLinkableRefund: (line: ShapeLine) => boolean;
  /** The card's billing frame (`cardBillingCurrency`): a line in it can become a plan. */
  cardBillingCurrency: (accountId: number) => string;
};

function isNotaCreditoExcludedLine(line: ShapeLine): boolean {
  return line.nota_credito_role === "annulled_purchase" || line.nota_credito_role === "matched_nota";
}

/** A negative line shown under «Abonos» (a payment, a credit): not a refund, not a nota pair. */
function isAbonoLine(line: ShapeLine, rules: ExpenseLineShapeRules): boolean {
  if (lineAmount(line).value >= 0 || rules.isGastosRefundLine(line)) return false;
  return line.nota_credito_role !== "matched_nota" && line.nota_credito_role !== "unmatched_nota";
}

/**
 * An unbilled pasted or fed charge the bank may void: a plain one, or one converted to cuotas (its
 * plan is the user's, undone in the same write, `markAnnulledPurchaseManually`).
 */
function canAnnul(line: ShapeLine): boolean {
  if (line.source !== "cc" || line.web_paste !== true || line.statement_line_id <= 0) return false;
  if (line.annulled != null || line.annulment != null || lineAmount(line).value <= 0) return false;
  // A feed-created plan's line too: the bank voiding the purchase voids the plan it stated.
  const converted =
    (line.installment_source === "manual" || line.installment_source === "feed") && line.installment_purchase_id != null;
  return !line.installment_flag || converted;
}

/** A plain one-shot card purchase: what the row can turn into a plan. */
function isPlainCardPurchase(line: ShapeLine): boolean {
  return (
    line.source === "cc" &&
    line.statement_line_id > 0 &&
    line.line_role === "purchase" &&
    !line.installment_flag &&
    lineAmount(line).value > 0 &&
    line.piece_seq == null &&
    line.pieces_remainder !== true &&
    line.nota_credito_role == null &&
    line.is_financing_cost !== true &&
    (line.gastos_scope ?? "both") === "both"
  );
}

export function withExpenseLineShapes<L extends ShapeLine>(
  lines: readonly L[],
  rules: ExpenseLineShapeRules
): L[] {
  return lines.map((line) => {
    return {
      ...line,
      abono: isAbonoLine(line, rules),
      pending_classification:
        line.line_role !== "installment_purchase_total" &&
        lineAmount(line).value > 0 &&
        line.category_slug === "unclassified" &&
        !isNotaCreditoExcludedLine(line),
      // A line converted to cuotas is its plan's row: deleting it would leave the plan without its line.
      can_delete:
        line.source === "cc" && line.web_paste === true && line.statement_line_id > 0 && line.installment_purchase_id == null,
      can_annul: canAnnul(line),
      // Only a line of the open cycle (the card feed or a paste) or one the bank lists in cuotas without
      // the count asks for a cuota count; a statement's one-shot line is settled as printed (user
      // decision 2026-11-08, the pre-F12 rule).
      // A line converts in its own currency, offered for the card's frame (a hand-made plan's): a
      // Chilean card's dollar side bills no cuotas (the bank prints none on that statement).
      can_make_installment:
        isPlainCardPurchase(line) &&
        (line.cuota_purchase_kind != null || line.web_paste === true) &&
        lineAmount(line).currency === rules.cardBillingCurrency(line.account_id),
      can_link_refund: rules.isLinkableRefund(line),
      can_edit_installment:
        line.source === "cc" && line.installment_source === "manual" && line.installment_purchase_id != null,
      can_edit_pieces:
        (line.source === "cc" || line.source === "checking") &&
        line.statement_line_id > 0 &&
        line.line_role === "purchase" &&
        !line.installment_flag &&
        line.checking_refund !== true &&
        lineAmount(line).value > 0,
    };
  });
}
