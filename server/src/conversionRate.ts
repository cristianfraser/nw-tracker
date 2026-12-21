import { isHomeCurrency } from "./displayUnits.js";

/**
 * A conversion's rate, read the same from either side: home currency per unit of the foreign one;
 * between two foreign currencies, the one whose code sorts later per unit of the other (dollars per
 * euro). Two decimals for a rate in the hundreds (pesos per dollar), four for one near 1.
 */
export function conversionRate(
  a: { amount: number; currency: string },
  b: { amount: number; currency: string },
  what: string
): { rate: number; base: string; quote: string } {
  if (a.currency === b.currency) throw new Error(`${what}: a conversion within ${a.currency}`);
  const x = Math.abs(a.amount);
  const y = Math.abs(b.amount);
  if (!(x > 0) || !(y > 0)) throw new Error(`${what}: a conversion with an empty leg`);
  const aIsQuote = isHomeCurrency(a.currency) || (!isHomeCurrency(b.currency) && a.currency > b.currency);
  const [quote, base] = aIsQuote ? [a, b] : [b, a];
  const raw = Math.abs(quote.amount) / Math.abs(base.amount);
  const digits = raw >= 20 ? 2 : 4;
  return { rate: Number(raw.toFixed(digits)), base: base.currency, quote: quote.currency };
}
