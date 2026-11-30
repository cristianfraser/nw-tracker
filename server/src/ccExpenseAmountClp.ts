import { convertCurrency } from "./rates.js";
import { roundToCurrency } from "./displayUnits.js";

/**
 * Frame units per unit of a foreign currency (the card's billing frame, `cardBillingCurrency`), by
 * currency code, standing in for every debt-frame rate of that currency: the anchor writer builds
 * the statement frame with them to split a balance into its frame part and one part per foreign
 * currency (the balance is affine in each rate — `ccStatementOwedByCurrencyByMonth` in
 * `ccBillingViews.ts`). Passed down the call chain to the functions that convert; absent, they
 * read the real debt-frame rates. A currency with no entry keeps its real rate.
 */
export type DebtFrameRates = ReadonlyMap<string, number>;

/** No stand-in rates: every conversion reads the real debt-frame rate. What a reader outside a split pass hands down. */
export const REAL_DEBT_FRAME_RATES: DebtFrameRates | undefined = undefined;

/** {@link DebtFrameRates} from its entries; every rate must be positive. */
export function debtFrameRates(entries: Iterable<readonly [string, number]>): DebtFrameRates {
  const rates = new Map<string, number>();
  for (const [currency, rate] of entries) {
    if (!(rate > 0)) throw new Error(`debtFrameRates: bad ${currency} rate ${rate}`);
    rates.set(currency, rate);
  }
  return rates;
}

/**
 * Units of the card's frame currency per unit of `currency`, for valuing it as card debt in the
 * statement frame: 1 for the frame itself; else the stored mid of the pair on or before
 * `fxDateIso` (the facturación's pay-by − 1, `balanceUsdFxDateIso`) through `rates.ts` — what the
 * document is priced at, never a live rate —, or the currency's rate in `rates` when given. Null
 * when no rate is on file. One path for every currency and every frame.
 */
export function debtFramePerUnit(
  currency: string,
  frame: string,
  fxDateIso: string | null,
  rates?: DebtFrameRates
): number | null {
  if (currency === frame) return 1;
  const given = rates?.get(currency);
  if (given != null) return given;
  if (!fxDateIso) return null;
  const r = convertCurrency(1, currency, frame, fxDateIso, { side: "mid", storedOnly: true });
  return r != null && r > 0 ? r : null;
}

/**
 * `amount` of `currency` in the statement frame ({@link debtFramePerUnit}), rounded to the frame's
 * coin. An amount of zero is zero; an amount with no rate on file THROWS, naming `what` — a sum
 * that skipped it would read the debt short without saying so.
 */
export function debtFrameAmount(
  amount: number,
  currency: string,
  frame: string,
  fxDateIso: string | null,
  rates: DebtFrameRates | undefined,
  what: string
): number {
  if (!Number.isFinite(amount)) throw new Error(`${what}: not an amount (${amount})`);
  if (amount === 0) return 0;
  const rate = debtFramePerUnit(currency, frame, fxDateIso, rates);
  if (rate == null) {
    throw new Error(`${what}: no ${currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${fxDateIso ?? "an unknown date"}`);
  }
  return roundToCurrency(amount * rate, frame);
}

/**
 * What a statement line bills in a statement-frame DEBT sum, in the card's frame currency: a frame
 * line as stored, a foreign amount through {@link debtFrameAmount} (the facturación's pay-by − 1,
 * or the rates of a split pass). Null only when the line bills nothing (a missing or zero amount);
 * a foreign amount with no rate throws. Import dedupe and line matching keep
 * {@link cardLineFrameAmountAtStoredRate}: a split pass must not change which lines match.
 */
export function debtCardLineFrameAmount(
  row: CcLineNativeInput,
  frame: string,
  fxDateIso: string | null,
  rates: DebtFrameRates | undefined,
  what: string
): number | null {
  return cardLineFrameAmountWith(row, frame, (amount, currency) => debtFrameAmount(amount, currency, frame, fxDateIso, rates, what));
}

/**
 * What a statement line bills in `frame` at the stored mid on or before `fxDateIso`: for comparing
 * amounts (import dedupe, plan matching at the statement date). Null when the line bills nothing
 * or no rate is on file — a line that cannot be priced matches nothing.
 */
export function cardLineFrameAmountAtStoredRate(row: CcLineNativeInput, frame: string, fxDateIso: string | null): number | null {
  return cardLineFrameAmountWith(row, frame, (amount, currency) => {
    const rate = debtFramePerUnit(currency, frame, fxDateIso);
    return rate == null ? null : roundToCurrency(amount * rate, frame);
  });
}

/** A statement line as its stored columns state it (migration 319). */
export type CcLineNativeInput = {
  installment_flag: number;
  amount: number | null;
  currency: string;
  cuota_amount: number | null;
};

/**
 * What a statement line bills, in its own currency: a cuota line its cuota, any other line its
 * amount; null when that is missing or zero. A line is in one currency.
 */
export function cardLineNativeAmount(row: CcLineNativeInput): { amount: number; currency: string } | null {
  const v = row.installment_flag === 1 ? row.cuota_amount : row.amount;
  if (v == null || !Number.isFinite(v) || v === 0) return null;
  return { amount: v, currency: row.currency };
}

/**
 * What a statement line bills in `frame`: a frame line's amount as stored (rounded to the frame's
 * coin), or its foreign amount through `toFrame(amount, currency)` (only called with a finite,
 * non-zero amount).
 */
export function cardLineFrameAmountWith(
  row: CcLineNativeInput,
  frame: string,
  toFrame: (amount: number, currency: string) => number | null
): number | null {
  const native = cardLineNativeAmount(row);
  if (!native) return null;
  return native.currency === frame ? roundToCurrency(native.amount, frame) : toFrame(native.amount, native.currency);
}
