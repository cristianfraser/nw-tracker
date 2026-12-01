/**
 * The two places a cuota plan's amount meets a fixed number (docs/card-billing-frame-plan.md,
 * wave 4): a matcher's absolute tolerance and a key's total. A plan is a contract in its card's
 * frame currency (`cardPlanCurrency`), so both are stated per currency scale here, once.
 */
import { planKeyTotal } from "../expenseKeys.js";
import { currencyMinorDigits } from "../displayUnits.js";

/**
 * An absolute tolerance of the plan matchers, stated in pesos (the scale the rules were tuned on:
 * the 500 of two purchase amounts agreeing, the 2.000 a plan's billed cuotas may fall short of its
 * principal, the 10.000 below which a nota de crédito annuls no purchase), in `currency`:
 *
 * - a currency counted in whole units (pesos): `pesos` exactly;
 * - a currency counted in cents (dollars, euros): `pesos` ÷ 1.000 — 0,50 / 2,00 / 10,00, about the
 *   same money (a dollar or a euro is about a thousand pesos).
 *
 * A card's frame is its issuer's primary currency, so no other scale occurs: any other throws.
 */
export function planTolerance(pesos: number, currency: string): number {
  const digits = currencyMinorDigits(currency);
  if (digits === 0) return pesos;
  if (digits === 2) return pesos / 1000;
  throw new Error(`planTolerance: no plan tolerance scale for ${currency.toUpperCase()} (${digits} minor digits)`);
}

/**
 * A plan total as a key states it (`installment-h:` keys, the «Total» rows' dedupe keys): in the
 * currency's minor units — whole pesos for a peso plan (byte-identical to the keys on file), cents
 * for a dollar or euro plan, so 100,20 and 100,45 are two keys.
 */
export function planKeyTotalIn(amount: number, currency: string): number {
  return planKeyTotal(amount, currencyMinorDigits(currency));
}
