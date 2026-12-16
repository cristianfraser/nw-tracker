/**
 * Stored money read in SQL (docs/money-integers-plan.md, step 2). A moved table keeps each amount as
 * a count of its currency's coins (`<column>_minor`); a reader that wants the amount divides by the
 * coin in the statement that reads it, with the row's currency. The division gives the same double
 * the legacy generated column served, so a reader moved here serves the same figure.
 */

/** `minor` (a SQL expression: a coin count, or NULL) as an amount in `currency` (a SQL expression). */
export function minorAmountSql(minor: string, currency: string): string {
  return `(${minor} * 1.0 / pow(10, (SELECT minor_digits FROM currencies WHERE code = ${currency})))`;
}
