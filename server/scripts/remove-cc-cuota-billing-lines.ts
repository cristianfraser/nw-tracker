/**
 * One-time cleanup for cuota-billing reference rows imported as purchases.
 *
 * At a facturación close, Santander's movement feed lists each cuota billing that cycle as a row
 * whose merchant is the reference `CUOT: <cuota №>OPER: <plan №>` valued at the monthly cuota
 * (first seen 2026-08-25 on the ·0901 master: 20 rows, 1.xxx.xxx CLP). Those rows re-list the
 * installment schedule the app already bills, so each one double-counts a cuota in the owed walk
 * and the open-month gastos. `importCcListingLines` now skips them at import
 * (`isCcCuotaBillingReferenceMerchant`); this script removes the ones already stored.
 *
 * Report by default. `--apply` deletes them through the supported evidence path: the earliest
 * affected transaction date is read BEFORE deleting, then valuations (stamp purge + re-walk from
 * that date) and billing balances are recomputed per account.
 *
 *   npx tsx scripts/remove-cc-cuota-billing-lines.ts            # report only
 *   npx tsx scripts/remove-cc-cuota-billing-lines.ts --apply
 */
import { db } from "../src/db.js";
import { isCcCuotaBillingReferenceMerchant } from "../src/ccWebPasteParse.js";
import {
  earliestTransactionDateForLineIds,
} from "../src/ccCrossImportDedupe.js";
import { deleteLines } from "../src/cards/lineWrites.js";

const apply = process.argv.includes("--apply");

type LineRow = {
  id: number;
  account_id: number;
  source_pdf: string;
  transaction_date: string | null;
  merchant: string | null;
  /** The line's amount, in its own `currency`. */
  amount: number | null;
  currency: string;
};

// Scoped to web-paste buckets: only the feed / a manual paste can carry this rendering — a PDF
// statement bills cuotas as installment lines with real merchant names.
const rows = db
  .prepare(
    `SELECT l.id, s.account_id, s.source_pdf, l.transaction_date, l.merchant,
            l.amount, l.currency
     FROM cc_statement_lines l
     JOIN cc_statements s ON s.id = l.statement_id
     WHERE s.source_kind IN ('listing_open', 'listing_other')
     ORDER BY s.account_id, l.transaction_date, l.id`
  )
  .all() as LineRow[];

const matches = rows.filter((r) => isCcCuotaBillingReferenceMerchant(r.merchant));

if (matches.length === 0) {
  console.log("No cuota-billing reference lines found in web-paste buckets. Nothing to do.");
  process.exit(0);
}

const byAccount = new Map<number, LineRow[]>();
for (const r of matches) {
  const list = byAccount.get(r.account_id) ?? [];
  list.push(r);
  byAccount.set(r.account_id, list);
}

/** Each currency's sum, `clp 12345 · usd 3.5`. */
function sumsByCurrency(list: readonly LineRow[]): string {
  const sums = new Map<string, number>();
  for (const r of list) sums.set(r.currency, (sums.get(r.currency) ?? 0) + (r.amount ?? 0));
  return [...sums].map(([currency, sum]) => `${currency} ${sum}`).join(" · ") || "0";
}

for (const [accountId, list] of byAccount) {
  console.log(`account ${accountId}: ${list.length} lines, sum ${sumsByCurrency(list)}`);
  for (const r of list) {
    console.log(`  line ${r.id}  ${r.transaction_date ?? "?"}  ${r.merchant}  ${r.currency}=${r.amount ?? ""}  (${r.source_pdf})`);
  }
}
console.log(`TOTAL: ${matches.length} lines, sum ${sumsByCurrency(matches)}`);

if (!apply) {
  console.log("\nReport only — re-run with --apply to delete (snapshot the DB first).");
  process.exit(0);
}

for (const [accountId, list] of byAccount) {
  const ids = list.map((r) => r.id);
  const removedFrom = earliestTransactionDateForLineIds(ids);
  const removed = deleteLines(accountId, ids, { what: "removing cuota-billing reference lines" });
  console.log(
    `account ${accountId}: deleted ${removed} lines, revalued from ${removedFrom ?? "(none)"}`
  );
}
console.log("Done.");
