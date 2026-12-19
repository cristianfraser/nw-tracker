/**
 * Cuota plans in any card currency (docs/history/card-statement-streams-plan.md §C, S3b): a plan is a
 * contract in its statement's currency, so a card's plans form one ledger per stream. Every reader
 * builds each stream's figures natively; the card's frame figure is the frame stream's figure plus
 * every other stream's converted into the frame here — the one statement-frame rule non-frame billed
 * amounts already use: the stored mid on the facturación's pay-by − 1 (`debtFrameFxDateIso`), which
 * on an open or projected month (a pay-by still ahead) is the latest stored mid, today's.
 */
import { debtFrameAmount, debtFramePerUnit } from "../ccLineFrameAmount.js";
import { apportionToCoin } from "../coinApportionment.js";
import { roundToCurrency } from "../displayUnits.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { debtFrameFxDateIso } from "./debtFxDate.js";
import { closeDateForBillingMonth } from "./facturacion.js";

/**
 * The statement-frame FX date of a facturación: its pay-by − 1 — the printed PAGAR HASTA of the
 * statement that closed it, else the pay-by derived from its best published close by the issuer's
 * rule (`debtFrameFxDateIso`).
 */
export function facturacionDebtFxDateIso(accountId: number, billingMonth: string): string | null {
  return debtFrameFxDateIso(accountId, closeDateForBillingMonth(accountId, billingMonth).close_ddmmyyyy);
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

/**
 * A figure of a plan stream given with its parts (a month's cuotas and the cuota of each plan in it),
 * in the frame for facturación `billingMonth` by {@link planStreamAmountInFrame}'s rule: the total
 * converted once, the parts apportioned to it to the frame's coin (`apportionToCoin`: largest
 * remainder), so they add up to it exactly. `total` must be the parts' sum in `currency`.
 */
export function planStreamPartsInFrame(
  accountId: number,
  currency: string,
  total: number,
  parts: readonly number[],
  billingMonth: string,
  what: string,
  frame: string = cardBillingCurrency(accountId)
): { total: number; parts: number[] } {
  const totalInFrame = planStreamAmountInFrame(accountId, currency, total, billingMonth, what, frame);
  if (parts.length === 0) return { total: totalInFrame, parts: [] };
  if (currency === frame) return { total: totalInFrame, parts: parts.map((p) => roundToCurrency(p, frame)) };
  const perUnit = debtFramePerUnit(currency, frame, facturacionDebtFxDateIso(accountId, billingMonth));
  if (perUnit == null) throw new Error(`${what}: no ${currency.toUpperCase()}/${frame.toUpperCase()} rate for facturación ${billingMonth}`);
  const out = apportionToCoin(
    parts.map((p) => p * perUnit),
    frame,
    { total: totalInFrame }
  );
  return { total: totalInFrame, parts: out.parts.map((p) => p!) };
}
