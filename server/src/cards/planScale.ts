/**
 * The two places a card amount meets a fixed number (docs/history/card-billing-frame-plan.md, wave 4): a
 * matcher's absolute tolerance or floor, and a plan key's total. A plan is a contract in its
 * currency (its statement's, any the card bills in), so both are stated per currency scale here, once.
 */
import { planKeyTotal } from "../expenseKeys.js";
import { currencyMinorDigits } from "../displayUnits.js";

/**
 * A card threshold stated in pesos, in `currency` (the card's frame, or the currency of the line it
 * judges): the scale the card rules were tuned on — the 500 of a listing amount agreeing with a
 * statement's (`purchaseAmountsMatch`), the 10.000 below which a nota de crédito annuls no purchase.
 * Cuotas and plan settlement are matched exactly, to the coin (`cards/cuotaSplit.ts`):
 *
 * - a currency counted in whole units (pesos): `pesos` exactly;
 * - a currency counted in cents (dollars, euros): `pesos` ÷ 1.000 — 0,50 / 2,00 / 10,00, about the
 *   same money (a dollar or a euro is about a thousand pesos).
 *
 * A card's frame is its issuer's primary currency, so no other scale occurs: any other throws.
 */
export function pesoScaledCardThreshold(pesos: number, currency: string): number {
  return pesoScaledCardThresholdForDigits(pesos, currency, currencyMinorDigits(currency));
}

/** {@link pesoScaledCardThreshold} for a currency whose minor digits the caller already read. */
export function pesoScaledCardThresholdForDigits(pesos: number, currency: string, digits: number): number {
  if (digits === 0) return pesos;
  if (digits === 2) return pesos / 1000;
  throw new Error(`pesoScaledCardThreshold: no card threshold scale for ${currency.toUpperCase()} (${digits} minor digits)`);
}

/**
 * A plan total as a key states it (`installment-h:` keys, the «Total» rows' dedupe keys): in the
 * currency's minor units — whole pesos for a peso plan (byte-identical to the keys on file), cents
 * for a dollar or euro plan, so 100,20 and 100,45 are two keys.
 */
export function planKeyTotalIn(amount: number, currency: string): number {
  return planKeyTotal(amount, currencyMinorDigits(currency));
}
