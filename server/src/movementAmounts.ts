/**
 * Native movement amounts (migration 169). A movement stores one `amount` in its own
 * `currency`; a cross-currency transfer additionally carries the to-leg as
 * `counter_amount`/`counter_currency` (fx_exchange: amount = CLP from-leg,
 * counter = USD to-leg). There is no stored CLP equivalent for non-CLP movements —
 * same as the legacy pair, where a USD movement's `amount_clp` was 0.
 *
 * Reader guidance:
 *   - Aggregations over mixed account sets: `movementClpLegOrZero` / `movementUsdLeg`
 *     (exact legacy `amount_clp` / `amount_usd` semantics — 0 / null when absent).
 *   - CLP-only surfaces (checking, cartola, depto): `requireMovementClp` — a non-CLP
 *     row there is bad data; throw, don't coerce (equity_daily precedent).
 *   - In-query sums: interpolate `MOVEMENT_CLP_LEG_SQL` / `MOVEMENT_USD_LEG_SQL`.
 */
import { minorAmountSql } from "./moneySql.js";
import { coreCurrencyCodes, isHomeCurrency } from "./displayUnits.js";

/**
 * A movement's currency: a core currency of the `currencies` table (pesos, dollars, euros today;
 * a new one is a row there). Data, not a closed union: validate with `isMovementCurrency`.
 */
export type MovementCurrency = string;

export function isMovementCurrency(value: unknown): value is MovementCurrency {
  return typeof value === "string" && coreCurrencyCodes().includes(value);
}

/** The codes a movement may be written in, upper case, for an error message. */
export function movementCurrencyChoices(): string {
  return coreCurrencyCodes()
    .map((c) => c.toUpperCase())
    .join("/");
}

/** The amount columns as stored on `movements` (currency widened for raw SQLite rows). */
export type MovementAmountFields = {
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
};

/** The row's leg in `currency` (its own amount, or a conversion's counter leg), or null when it has none. */
export function movementLeg(row: MovementAmountFields, currency: string): number | null {
  if (row.currency === currency) return row.amount;
  if (row.counter_currency === currency) return row.counter_amount;
  return null;
}

const legOf = movementLeg;

/** The row's CLP leg, or 0 when it has none — exact legacy `amount_clp` semantics. */
export function movementClpLegOrZero(row: MovementAmountFields): number {
  return legOf(row, "clp") ?? 0;
}

/** The row's USD leg, or null when it has none — exact legacy `amount_usd` semantics. */
export function movementUsdLeg(row: MovementAmountFields): number | null {
  return legOf(row, "usd");
}

/**
 * CLP-only surfaces: the movement must be CLP-denominated (its primary leg — a
 * cross-currency transfer's CLP from-leg qualifies). Throws otherwise: on these
 * surfaces a non-CLP row is a data problem to fix, not a value to coerce.
 */
export function requireMovementClp(
  row: MovementAmountFields & { id?: number | null },
  context?: string
): number {
  if (isHomeCurrency(row.currency)) return row.amount;
  throw new Error(
    `Movement${row.id != null ? ` ${row.id}` : ""} is ${row.currency}-denominated on a CLP-only surface${
      context ? ` (${context})` : ""
    }`
  );
}

/** SQL column list for the amount fields, single sourced for movements SELECTs. */
export const MOVEMENT_AMOUNT_COLUMNS_SQL = `${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency`;

/** In-query CLP leg (legacy `amount_clp` semantics). Movements table only. */
export const MOVEMENT_CLP_LEG_SQL = `(CASE WHEN currency = 'clp' THEN ${minorAmountSql("amount_minor", "currency")} WHEN counter_currency = 'clp' THEN ${minorAmountSql("counter_amount_minor", "counter_currency")} ELSE 0 END)`;

/** In-query USD leg (legacy `amount_usd` semantics: NULL when absent). Movements table only. */
export const MOVEMENT_USD_LEG_SQL = `(CASE WHEN currency = 'usd' THEN ${minorAmountSql("amount_minor", "currency")} WHEN counter_currency = 'usd' THEN ${minorAmountSql("counter_amount_minor", "counter_currency")} END)`;
