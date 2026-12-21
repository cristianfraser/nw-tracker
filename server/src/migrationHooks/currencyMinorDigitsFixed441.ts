import type { Database as DatabaseType } from "better-sqlite3";
import { CURRENCY_MINOR_DIGITS_FIXED_TRIGGER } from "../moneySql.js";

/**
 * Migration 441: `currencies.minor_digits` is fixed once amounts are stored as coins of it
 * (docs/history/money-integers-plan.md). A BEFORE trigger on the column refuses a change; nothing at runtime
 * writes `currencies`, and a currency in use cannot be deleted (its references).
 */
export function runCurrencyMinorDigitsFixed441(dbi: DatabaseType): void {
  dbi.exec(CURRENCY_MINOR_DIGITS_FIXED_TRIGGER);
}
