/**
 * Stored money read in SQL (docs/history/money-integers-plan.md, step 2). A moved table keeps each amount as
 * a count of its currency's coins (`<column>_minor`); a reader that wants the amount divides by the
 * coin in the statement that reads it, with the row's currency. The division gives the same double
 * the legacy generated column served, so a reader moved here serves the same figure.
 */

/** `minor` (a SQL expression: a coin count, or NULL) as an amount in `currency` (a SQL expression). */
export function minorAmountSql(minor: string, currency: string): string {
  return `(${minor} * 1.0 / pow(10, (SELECT minor_digits FROM currencies WHERE code = ${currency})))`;
}

/**
 * A currency's `minor_digits` cannot change (migration 441): every stored `<column>_minor` is a count
 * of coins of it, read by {@link minorAmountSql}, so a changed digit count would rescale every stored
 * amount of the currency tenfold per digit, silently. A deliberate rescale is a migration that drops
 * this trigger, rescales the currency's `_minor` columns, sets the digits and creates it again.
 * The text is the one migration 441 installed on every migrated database, its path to the plan included
 * (now `docs/history/`): changing it here alone would make a new database differ from a migrated one.
 */
export const CURRENCY_MINOR_DIGITS_FIXED_TRIGGER = `CREATE TRIGGER currencies_minor_digits_fixed_bu BEFORE UPDATE OF minor_digits ON currencies
WHEN OLD.minor_digits IS NOT NEW.minor_digits BEGIN
  SELECT RAISE(ABORT, 'currencies.minor_digits is fixed: stored amounts are counts of its coins (a rescale is a migration, docs/money-integers-plan.md)');
END`;
