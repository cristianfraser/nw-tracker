/**
 * What the facturado matcher (`src/ccFacturadoFinancingAuto.ts`) would write, without writing it:
 * matches (with their proof), ambiguous facturados, near misses, stale records and charges that
 * became plans, as JSON on stdout. Run it on a copy of the database at two commits and diff the
 * outputs to see what a matcher change does to real data (docs/history/card-pays-card-plan.md, check C2).
 *
 *   NW_TRACKER_TEST_DB=<absolute path of a copy> npx tsx scripts/report-facturado-financing.ts
 *
 * Importing db.ts applies pending migrations to the database it opens, so it refuses to run
 * without `NW_TRACKER_TEST_DB` unless `--primary` is given.
 */
const primary = process.argv.includes("--primary");
if (!process.env.NW_TRACKER_TEST_DB && !primary) {
  console.error(
    "report-facturado-financing: set NW_TRACKER_TEST_DB=<database> to choose the database, or pass --primary to read the " +
      "primary database (importing db.ts applies its pending migrations)."
  );
  process.exit(2);
}
if (process.env.NW_TRACKER_TEST_DB && primary) {
  console.error("report-facturado-financing: --primary and NW_TRACKER_TEST_DB both given — pick one database.");
  process.exit(2);
}

const { planFacturadoFinancingLinks } = await import("../src/ccFacturadoFinancingAuto.js");

const plan = planFacturadoFinancingLinks();
const byFacturado = <T extends { financed_account_id: number; financed_billing_month: string }>(rows: T[]): T[] =>
  [...rows].sort(
    (a, b) => a.financed_account_id - b.financed_account_id || a.financed_billing_month.localeCompare(b.financed_billing_month)
  );
console.log(
  JSON.stringify(
    {
      matches: byFacturado(plan.matches),
      ambiguous: byFacturado(plan.ambiguous),
      near_misses: byFacturado(plan.near_misses),
      stale_record_ids: [...plan.stale_record_ids].sort((a, b) => a - b),
      charges_to_plans: plan.charges_to_plans,
    },
    null,
    2
  )
);
