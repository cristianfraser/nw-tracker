/**
 * The display units a request may name: the core currencies of `currencies` (CLP, USD, EUR), plus
 * `uf` where a surface accepts it. The one place a route reads `?unit=`; anything else is a 400,
 * never a silent fallback.
 *
 * A unit is offered, warmed and served only once the install holds its rates ({@link displayUnitCodes}):
 * a new one has none before its first sync, and the euro's come only with a Banco Central account. A
 * request for one without is a 409 ({@link DisplayUnitWithoutRatesError}).
 *
 * A surface whose builders only know CLP and USD (or CLP, USD and UF) names what it supports, and
 * a request for any other unit is refused with an error naming the surface
 * ({@link DisplayUnitNotSupportedError}) — never served in pesos.
 */
import { db } from "./db.js";
import type { CurrenciesResponse, CurrencyDto } from "nw-tracker-contracts/dto";
import { dbStateMemo } from "./dbStateMemo.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { hasStoredRates } from "./rates.js";
import { fromMinor, isWholeCoin, roundToMinor, toMinor } from "nw-tracker-contracts/formats/money";

const selCore = db.prepare(`SELECT code FROM currencies WHERE tier = 'core' ORDER BY code`);

/** The core currencies, memoized until the table changes. */
export function coreCurrencyCodes(): readonly string[] {
  return dbStateMemo("currencies|core", "all", () => (selCore.all() as { code: string }[]).map((r) => r.code));
}

/** The core currencies a figure can be shown in now: those the install holds the rates of. */
export function displayUnitCodes(): readonly string[] {
  return coreCurrencyCodes().filter((code) => hasStoredRates(HOME_CURRENCY, code));
}

const selCurrencies = db.prepare(
  `SELECT code, symbol, minor_digits, COALESCE(display_digits, minor_digits) AS display_digits, symbol_after, tier
   FROM currencies ORDER BY CASE tier WHEN 'core' THEN 0 ELSE 1 END, code`
);

/** `GET /api/currencies`: every loaded currency (core first), for the client's unit picker and formats. */
export function currenciesPayload(): CurrenciesResponse {
  const rows = selCurrencies.all() as (Omit<CurrencyDto, "symbol_after" | "display_unit"> & { symbol_after: number })[];
  const units = displayUnitCodes();
  return { currencies: rows.map((r) => ({ ...r, symbol_after: r.symbol_after === 1, display_unit: units.includes(r.code) })) };
}

/** A display-unit problem in a request: the route answers it with its `status`, never a 500. */
export class DisplayUnitRequestError extends Error {
  readonly status: 400 | 409 = 400;
}

/** The unit is known and the install holds none of its rates: a state of the install, not a bad request. */
export class DisplayUnitWithoutRatesError extends DisplayUnitRequestError {
  override readonly status = 409;
  readonly code = "unit_without_rates";
  constructor(readonly unit: string) {
    super(`No rates on file for display unit ${unit}`);
  }
}

/** A surface asked for a unit its builders do not support yet. */
export class DisplayUnitNotSupportedError extends DisplayUnitRequestError {
  constructor(
    readonly unit: string,
    readonly surface: string,
    readonly supported: readonly string[]
  ) {
    super(`${surface} does not support display unit ${unit} yet (supports ${supported.join(", ")})`);
  }
}

/** `raw` as a display unit (lowercase core code, or `uf` when `allowUf`); `fallback` when absent. */
export function parseDisplayUnit(raw: unknown, fallback: string, opts?: { allowUf?: boolean }): string {
  if (raw == null || raw === "") return fallback;
  if (typeof raw !== "string") throw new DisplayUnitRequestError(`unit must be a currency code`);
  const code = raw.toLowerCase();
  if (opts?.allowUf && code === "uf") return code;
  if (!coreCurrencyCodes().includes(code)) {
    throw new DisplayUnitRequestError(
      `unit ${raw} is not a loaded currency (${coreCurrencyCodes().join(", ")}${opts?.allowUf ? ", uf" : ""})`
    );
  }
  return code;
}

/**
 * A request's display unit: `?unit=<code>`, else CLP. With `supported`, a unit outside it throws
 * {@link DisplayUnitNotSupportedError}; one the install holds no rates of, {@link DisplayUnitWithoutRatesError}.
 */
export function requestDisplayUnit(
  query: Record<string, unknown>,
  opts: { surface: string; allowUf?: boolean; supported?: readonly string[] }
): string {
  const unit = parseDisplayUnit(query.unit, "clp", { allowUf: opts.allowUf });
  if (opts.supported && !opts.supported.includes(unit)) {
    throw new DisplayUnitNotSupportedError(unit, opts.surface, opts.supported);
  }
  if (!hasStoredRates(HOME_CURRENCY, unit)) throw new DisplayUnitWithoutRatesError(unit);
  return unit;
}

const selMinorDigits = db.prepare(`SELECT code, minor_digits FROM currencies`);

/** Minor digits of every loaded currency (UF included), memoized until the table changes. */
function minorDigitsByCode(): ReadonlyMap<string, number> {
  return dbStateMemo("currencies|minor_digits", "all", () => {
    const out = new Map<string, number>();
    for (const r of selMinorDigits.all() as { code: string; minor_digits: number }[]) out.set(r.code, r.minor_digits);
    return out;
  });
}

/** `code` is a currency of the `currencies` table (UF included). */
export function isLoadedCurrency(code: string): boolean {
  return minorDigitsByCode().has(code);
}

/** How many decimals `code` is counted in (CLP 0, USD 2, UF 4); throws for an unknown code. */
export function currencyMinorDigits(code: string): number {
  const d = minorDigitsByCode().get(code);
  if (d == null) throw new Error(`currencyMinorDigits: ${JSON.stringify(code)} is not in currencies`);
  return d;
}

/**
 * `value` rounded to `code`'s smallest coin (a peso, a cent, a ten-thousandth of a UF). A
 * difference of float noise below zero (120,44 − 120,34 − 0,1) rounds to 0, never −0.
 */
export function roundToCurrency(value: number, code: string): number {
  return roundToMinorDigits(value, currencyMinorDigits(code));
}

/** {@link roundToCurrency} for a currency whose minor digits the caller already read. */
export function roundToMinorDigits(value: number, minorDigits: number): number {
  const f = 10 ** minorDigits;
  return Math.round(value * f) / f + 0;
}

/**
 * The sum of `values`, amounts in `code`, rounded to its coin at every step: amounts with cents
 * carry binary float noise (1643,28 + 37,1 is 1680,3799999999999), so a sum that is compared,
 * keyed or served goes through here. Peso sums are integers either way.
 */
export function sumInCurrency(values: Iterable<number>, code: string): number {
  let sum = 0;
  for (const v of values) sum = roundToCurrency(sum + v, code);
  return sum;
}

/** `value` in `code` rounded to its smallest coin, as a count of coins (`roundToMinor`, half up). */
export function roundToMinorIn(value: number, code: string): number {
  return roundToMinor(value, currencyMinorDigits(code));
}

/**
 * `amount` in `code` as a count of its coins, or null when it is not a whole coin: the key of an exact
 * match against stored coins, which no amount between two coins can meet.
 */
export function wholeMinorIn(amount: number, code: string): number | null {
  const digits = currencyMinorDigits(code);
  return isWholeCoin(amount, digits) ? roundToMinor(amount, digits) : null;
}

/**
 * `sum` plus a stored `amount`, both in `code`, added as counts of its coins: the running sum of a
 * stream's stored figures, exact. `amount` must be a whole coin (`toMinorIn` throws otherwise);
 * `sum` is rounded to the coin (a running sum of coins is one already).
 */
export function addStoredIn(sum: number, amount: number, code: string): number {
  return fromMinorIn(roundToMinorIn(sum, code) + toMinorIn(amount, code), code);
}

/** The sum of stored `amounts` in `code`, added as counts of its coins (each a whole coin, `toMinorIn` throws otherwise). */
export function sumStoredIn(amounts: Iterable<number>, code: string): number {
  let minor = 0;
  for (const a of amounts) minor += toMinorIn(a, code);
  return fromMinorIn(minor, code);
}

/** `amount` in `code` as a count of its coins; throws unless it is a whole coin (`toMinor`): what a writer stores. */
export function toMinorIn(amount: number, code: string): number {
  return toMinor(amount, currencyMinorDigits(code));
}

/** A count of `code`'s coins back as an amount (`fromMinor`). */
export function fromMinorIn(minor: number, code: string): number {
  return fromMinor(minor, currencyMinorDigits(code));
}

/** `code`'s smallest coin: 1 peso, 0,01 dollars, 0,0001 UF. */
export function currencySmallestCoin(code: string): number {
  return 10 ** -currencyMinorDigits(code);
}

/** The units the warmers build caches for: every one offered. */
export function warmedDisplayUnits(): readonly string[] {
  return displayUnitCodes();
}

/** The ledger's home currency (pesos) and its test: one definition, shared with the client. */
export { HOME_CURRENCY, isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
