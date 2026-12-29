/**
 * Exact arithmetic on the decimal texts a document prints (a coin's units, up to 18 decimals): a count that is
 * added, subtracted or compared as a float is no longer the printed one.
 */
import { z } from "zod";

const DECIMALS = 18;
const PATTERN = /^(?:0|[1-9]\d*)(?:\.(\d{1,18}))?$/;

/** A non-negative decimal in plain digits with a dot: `0.0504`, `12`. */
export const decimalTextSchema = z.string().regex(PATTERN, { message: "not a plain decimal number" });

function scaled(text: string): bigint {
  const m = PATTERN.exec(text);
  if (!m) throw new Error(`not a plain decimal number: «${text}»`);
  const [whole = "", fraction = ""] = text.split(".");
  return BigInt(whole + fraction.padEnd(DECIMALS, "0"));
}

function textOf(value: bigint): string {
  if (value < 0n) throw new Error("a decimal below zero");
  const digits = value.toString().padStart(DECIMALS + 1, "0");
  const fraction = digits.slice(-DECIMALS).replace(/0+$/, "");
  return digits.slice(0, -DECIMALS) + (fraction === "" ? "" : `.${fraction}`);
}

/** Negative, zero or positive as `a` is below, equal to or above `b`. */
export function compareDecimals(a: string, b: string): number {
  const d = scaled(a) - scaled(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

/** `a + b`. */
export function addDecimals(a: string, b: string): string {
  return textOf(scaled(a) + scaled(b));
}

/** `a − b`; throws when it is below zero. */
export function subtractDecimals(a: string, b: string): string {
  return textOf(scaled(a) - scaled(b));
}

/** `a ÷ b` to `places` decimals, half up; throws on a zero `b`. With `b` one it rounds `a`. */
export function divideDecimals(a: string, b: string, places: number): string {
  const divisor = scaled(b);
  if (divisor === 0n) throw new Error(`${a} ÷ 0`);
  const quotient = (scaled(a) * 10n ** BigInt(places) * 2n + divisor) / (divisor * 2n);
  return textOf(quotient * 10n ** BigInt(DECIMALS - places));
}

/** `a × b`, exact; throws when it needs more decimals than are kept. */
export function multiplyDecimals(a: string, b: string): string {
  const product = scaled(a) * scaled(b);
  const unit = 10n ** BigInt(DECIMALS);
  if (product % unit !== 0n) throw new Error(`${a} × ${b} has more than ${DECIMALS} decimals`);
  return textOf(product / unit);
}
