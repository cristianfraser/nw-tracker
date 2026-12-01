import { convertCurrency } from "./rates.js";
import { roundToCurrency } from "./displayUnits.js";

/**
 * Units of the card's frame currency per unit of `currency`, for valuing it as card debt in the
 * statement frame: 1 for the frame itself; else the stored mid of the pair on or before
 * `fxDateIso` (the facturación's pay-by − 1, `debtFrameFxDateIso`) through `rates.ts` — what the
 * document is priced at, never a live rate. Null when no rate is on file. One path for every
 * currency and every frame.
 */
export function debtFramePerUnit(currency: string, frame: string, fxDateIso: string | null): number | null {
  if (currency === frame) return 1;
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
  what: string
): number {
  if (!Number.isFinite(amount)) throw new Error(`${what}: not an amount (${amount})`);
  if (amount === 0) return 0;
  const rate = debtFramePerUnit(currency, frame, fxDateIso);
  if (rate == null) {
    throw new Error(`${what}: no ${currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${fxDateIso ?? "an unknown date"}`);
  }
  return roundToCurrency(amount * rate, frame);
}

/**
 * What a statement line bills in a statement-frame DEBT sum, in the card's frame currency: a frame
 * line as stored, a non-frame amount through {@link debtFrameAmount} (the facturación's pay-by − 1).
 * Null only when the line bills nothing (a missing or zero amount); a non-frame amount with no rate
 * throws. Import dedupe and line matching keep {@link cardLineFrameAmountAtStoredRate}, which never
 * throws.
 */
export function debtCardLineFrameAmount(
  row: CcLineNativeInput,
  frame: string,
  fxDateIso: string | null,
  what: string
): number | null {
  return cardLineFrameAmountWith(row, frame, (amount, currency) => debtFrameAmount(amount, currency, frame, fxDateIso, what));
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
 * coin), or its non-frame amount through `toFrame(amount, currency)` (only called with a finite,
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
