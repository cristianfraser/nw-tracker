/**
 * Amounts of money as integer counts of their currency's smallest coin («minor units»: a peso, a
 * cent, a ten-thousandth of a UF). Pure on the currency's `minorDigits` (the `currencies` row's
 * `minor_digits`); the server resolves a code to its digits (`displayUnits.ts`).
 *
 * Two ways in, one way out:
 * - {@link roundToMinor} rounds any figure to the coin, as `Math.round` does (half up: −2,5 → −2).
 *   Every whole-coin key and comparison on file was built with it.
 * - {@link toMinor} reads an amount a document or a person stated: it must already be a whole coin
 *   (within binary float noise), else it throws — never a silent rounding.
 * - {@link fromMinor} divides back (`minor / 10 ** digits`), the same double an integer column's
 *   generated decimal column computes.
 *
 * Plan: docs/history/money-integers-plan.md. Cases: `server/contracts/data/moneyMinorCases.json`.
 */

function scale(minorDigits: number): number {
  if (!Number.isInteger(minorDigits) || minorDigits < 0 || minorDigits > 8) {
    throw new Error(`minor digits must be an integer from 0 to 8, got ${minorDigits}`);
  }
  return 10 ** minorDigits;
}

/**
 * Whether `amount` is a whole number of coins counted in `minorDigits` decimals. Binary floating
 * point is allowed for: the noise of a sum or difference of coin amounts (a ten-thousandth of a
 * coin), and for a large amount a tolerance relative to its size in coins (the product's rounding
 * error grows with it). A further decimal is still told apart for amounts up to 1e12 coins.
 */
export function isWholeCoin(amount: number, minorDigits: number): boolean {
  if (!Number.isFinite(amount)) return false;
  const inCoins = amount * scale(minorDigits);
  return Math.abs(Math.round(inCoins) - inCoins) <= Math.max(1e-4, 4 * Number.EPSILON * Math.abs(inCoins));
}

/** `value` rounded to its coin, as a count of coins (`Math.round`, half up; never −0). */
export function roundToMinor(value: number, minorDigits: number): number {
  if (!Number.isFinite(value)) throw new Error(`roundToMinor: ${value} is not a finite amount`);
  const minor = Math.round(value * scale(minorDigits)) + 0;
  if (!Number.isSafeInteger(minor)) throw new Error(`roundToMinor: ${value} is beyond a safe count of coins`);
  return minor;
}

/** A stated amount as a count of its coins; throws when it is not a whole coin. */
export function toMinor(amount: number, minorDigits: number): number {
  if (!isWholeCoin(amount, minorDigits)) {
    throw new Error(`toMinor: ${amount} is not a whole coin of a currency counted in ${minorDigits} decimals`);
  }
  return roundToMinor(amount, minorDigits);
}

/** A count of coins back as an amount: `minor / 10 ** minorDigits` (never −0). */
export function fromMinor(minor: number, minorDigits: number): number {
  if (!Number.isSafeInteger(minor)) throw new Error(`fromMinor: ${minor} is not a safe integer count of coins`);
  return minor / scale(minorDigits) + 0;
}
