/**
 * The expense line as it goes over the wire: its money is `amount` (the currency it happened in),
 * `converted` (its value in the requested display unit, `lineMoney.ts`) and, on a card line,
 * `billing_value` (its value in its card's billing frame, as the facturación counts it; set by the
 * «card billing values» step); the builders' peso and dollar fields (`amount_clp`, `amount_usd`,
 * `amount_usd_at_expense`, `clp_rate_source`, `installment_total_clp` — on the wire the plan total is
 * `installment_total`, a `Money` in the card's frame) and the internal `values` stay inside the server.
 * The line's names go out as its one shown name (`name`, `expenseShownName.ts`) plus the bank's text
 * for the ⓘ card (`name_detail`); the pipeline's name fields (`merchant`, `display_merchant`,
 * `payment_name`, `merchant_processor`, the refunded purchase's) stay inside the server too.
 * A linked refund's spending lines (`spendingLines`) are sent as lines of their own, never inside it.
 * Every route that sends lines sends them through this. Typed structurally (no import of the server
 * line type) so the line builders can use it without an import cycle.
 */
import type { FlowCcExpenseLineRow as WireExpenseLine, LineUnitValue, Money, RefundablePurchase, RefundedPurchase } from "nw-tracker-contracts/dto/flows";
import { shownNameFields, type ShownNameSource } from "./expenseShownName.js";
import { lineAmount, lineConvertedForWire } from "./lineMoney.js";

/** The wire fields a server line carries as they go out; the seam builds the others. */
type WirePassThrough = Omit<
  WireExpenseLine,
  "amount" | "converted" | "name" | "name_detail" | "manual_description" | "refund_of" | "refund_suggestion" | "refund_purchases"
>;

type ServerLine = WirePassThrough &
  ShownNameSource & {
    refund_of?: ShownNameSource & NonNullable<WireExpenseLine["refund_of"]>;
    refund_suggestion?: ShownNameSource & Omit<RefundablePurchase, "name"> & { amount: Money };
    refund_purchases?: (ShownNameSource & Omit<RefundedPurchase, "name">)[];
    spending_lines?: unknown;
    share_of?: Parameters<typeof lineConvertedForWire>[0]["share_of"];
    slice_of_purchase_key?: string;
    amount_clp: number;
    amount_usd?: number | null;
    amount_usd_at_expense?: number | null;
    clp_rate_source?: unknown;
    installment_total_clp?: number | null;
    amount?: Money;
    values?: Record<string, LineUnitValue>;
  };

/** Throws on a line the «line money» step has not seen (`lineAmount`); past it the line has its money. */
function assertLineMoney<L extends { amount?: Money }>(l: L): asserts l is L & { amount: Money } {
  lineAmount(l);
}

export function toWireExpenseLine(l: ServerLine, unit: string): WireExpenseLine {
  assertLineMoney(l);
  const converted = lineConvertedForWire(l, unit);
  if (l.source === "cc" && l.billing_value == null) {
    throw new Error(`card line ${l.statement_line_id}: no billing value (the «card billing values» step has not run)`);
  }
  const {
    amount_clp: _c,
    amount_usd: _u,
    amount_usd_at_expense: _e,
    clp_rate_source: _r,
    installment_total_clp: _it,
    values: _v,
    merchant,
    display_merchant: _dm,
    payment_name: _pn,
    merchant_processor: _mp,
    spending_lines: _sl,
    share_of: _so,
    slice_of_purchase_key: _sp,
    refund_of,
    refund_suggestion,
    refund_purchases,
    ...wire
  } = l;
  const names = shownNameFields(l, `expense line ${l.purchase_key}`, refund_of);
  const refund = refund_of
    ? (({ merchant: _rm, display_merchant: _rdm, payment_name: _rpn, merchant_processor: _rmp, ...rest }) => rest)(refund_of)
    : undefined;
  const line: WireExpenseLine = {
    ...wire,
    ...names,
    ...(l.source === "manual" && merchant != null ? { manual_description: merchant } : {}),
    ...(refund ? { refund_of: refund } : {}),
    ...(refund_suggestion
      ? {
          refund_suggestion: {
            flow_id: refund_suggestion.flow_id,
            purchase_date: refund_suggestion.purchase_date,
            amount: refund_suggestion.amount,
            name: shownNameFields(refund_suggestion, `expense line ${l.purchase_key} (suggested purchase)`).name,
          },
        }
      : {}),
    ...(refund_purchases
      ? {
          refund_purchases: refund_purchases.map((p) => ({
            flow_id: p.flow_id,
            purchase_date: p.purchase_date,
            name: shownNameFields(p, `expense line ${l.purchase_key} (refunded purchase)`).name,
            amount: p.amount,
            ...(p.stated ? { stated: true as const } : {}),
          })),
        }
      : {}),
    converted,
  };
  return line;
}

export function toWireExpenseLines(lines: readonly ServerLine[], unit: string): WireExpenseLine[] {
  return lines.map((l) => toWireExpenseLine(l, unit));
}
