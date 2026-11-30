/**
 * A line's value in a unit, as the server gave it (`FlowCcExpenseLineRow.converted`, in the unit the
 * lines were requested in): the client never converts. A unit the line has no value in reads as its
 * own amount when the line is in that unit, else throws. A card line's figure in its card's billing
 * frame is the server's `billing_value`, read as it is.
 */
import type { FlowCcExpenseLineRow } from "./types";

type MoneyLine = Pick<FlowCcExpenseLineRow, "amount" | "converted">;

export function lineValueIn(line: MoneyLine, unit: string): number {
  if (line.converted && line.converted.currency === unit) return line.converted.value;
  if (line.amount.currency === unit) return line.amount.value;
  throw new Error(`expense line has no value in ${unit}`);
}

/** A card line's value in its card's billing frame (`billing_value`); throws on a line that is no card's. */
export function lineBillingValue(line: Pick<FlowCcExpenseLineRow, "billing_value" | "statement_line_id">): number {
  if (!line.billing_value) throw new Error(`expense line ${line.statement_line_id} has no billing value (not a card line)`);
  return line.billing_value.value;
}
