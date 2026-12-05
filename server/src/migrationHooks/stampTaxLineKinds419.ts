import type { Database as DatabaseType } from "better-sqlite3";
import { cardLineKindOfAmount } from "nw-tracker-contracts";

/**
 * Migration 419 hook: a stored card line whose merchant is BCI's stamp-tax wording
 * («IMPUESTO DL 3475 …») and whose kind the rules now read as a financing charge takes that kind
 * (the kind trigger re-derives it on a merchant write; this lines up what is already stored). Only
 * lines of that wording are looked at, and only a `card_purchase` moves. Throws when a line's
 * statement is missing. Pure: no `db` import.
 */
export function runStampTaxLineKinds419(dbi: DatabaseType): void {
  const rows = dbi
    .prepare(
      `SELECT l.id, l.merchant, l.amount, l.currency, l.installment_flag, s.currency AS statement_currency
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
       WHERE l.kind = 'card_purchase' AND l.merchant LIKE '%IMPUESTO DL 3475%'`
    )
    .all() as { id: number; merchant: string; amount: number; currency: string; installment_flag: number; statement_currency: string }[];
  const write = dbi.prepare(`UPDATE cc_statement_lines SET kind = 'financing_charge' WHERE id = ? AND kind = 'card_purchase'`);
  for (const r of rows) {
    const kind = cardLineKindOfAmount({
      installment_flag: r.installment_flag,
      merchant: r.merchant,
      amount: r.amount,
      currency: r.currency,
      statement_currency: r.statement_currency,
    });
    if (kind === "financing_charge") write.run(r.id);
  }
}
