/**
 * Cuota plans in any card currency (docs/card-statement-streams-plan.md §C, S3b): a plan is a
 * contract in its statement's currency, so a card's plans form one ledger per stream. Every reader
 * builds each stream's figures natively; the card's frame figure is the frame stream's figure plus
 * every other stream's converted into the frame here — the one statement-frame rule foreign billed
 * amounts already use: the stored mid on the facturación's pay-by − 1 (`balanceUsdFxDateIso`), which
 * on an open or projected month (a pay-by still ahead) is the latest stored mid, today's.
 */
import { debtFrameAmount } from "../ccExpenseAmountClp.js";
import { roundToCurrency } from "../displayUnits.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { balanceUsdFxDateIso } from "./debtFxDate.js";
import { closeDateForBillingMonth } from "./facturacion.js";

/**
 * The statement-frame FX date of a facturación: its pay-by − 1 — the printed PAGAR HASTA of the
 * statement that closed it, else the pay-by derived from its best published close by the issuer's
 * rule (`balanceUsdFxDateIso`).
 */
export function facturacionDebtFxDateIso(accountId: number, billingMonth: string): string | null {
  return balanceUsdFxDateIso(accountId, closeDateForBillingMonth(accountId, billingMonth).close_ddmmyyyy);
}

/**
 * `amount` of a plan stream in `currency` as a figure of the card's billing frame for facturación
 * `billingMonth`: as it is (to the frame's coin) in the frame stream, else at the stored mid on that
 * facturación's pay-by − 1 ({@link facturacionDebtFxDateIso}). An amount with no rate on file throws,
 * naming `what` — a frame total that left it out would read short.
 */
export function planStreamAmountInFrame(
  accountId: number,
  currency: string,
  amount: number,
  billingMonth: string,
  what: string,
  frame: string = cardBillingCurrency(accountId)
): number {
  if (currency === frame) return roundToCurrency(amount, frame);
  return debtFrameAmount(amount, currency, frame, facturacionDebtFxDateIso(accountId, billingMonth), what);
}
