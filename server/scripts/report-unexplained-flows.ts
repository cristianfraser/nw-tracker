/**
 * Report-only (docs/invariant-checks-plan.md §7c, I7 «Baseline»): each month's «sin explicar» of the
 * flows overview, the known conversion costs and the residual the nightly check would judge
 * (`flowsUnexplained.ts`), with whether every cartola of the month is on file. Read it to choose
 * `UNEXPLAINED_FLOWS_START_MONTH` (the first month after which every residual is rounding) and to
 * see whether the tolerance fits. Writes nothing; run it on a copy of the live database:
 *
 *   NW_TRACKER_TEST_DB=<absolute path of a snapshot copy> BACKGROUND_JOBS_ENABLED=0 \
 *     npx tsx scripts/report-unexplained-flows.ts [--from=YYYY-MM] [--json]
 *
 * (from `server/`). Without `NW_TRACKER_TEST_DB` it refuses unless `--primary` is given: importing
 * db.ts applies the database's pending migrations, even for a report.
 */
const primary = process.argv.includes("--primary");
if (!process.env.NW_TRACKER_TEST_DB && !primary) {
  console.error(
    "report-unexplained-flows: set NW_TRACKER_TEST_DB=<database> to choose the database (a snapshot copy), or pass " +
      "--primary to read the primary database (importing db.ts applies its pending migrations)."
  );
  process.exit(2);
}
if (process.env.NW_TRACKER_TEST_DB && primary) {
  console.error("report-unexplained-flows: --primary and NW_TRACKER_TEST_DB both given — pick one database.");
  process.exit(2);
}
const fromArg = process.argv.find((a) => a.startsWith("--from="))?.slice("--from=".length) ?? null;
if (fromArg != null && !/^\d{4}-\d{2}$/.test(fromArg)) {
  console.error(`report-unexplained-flows: --from must be YYYY-MM, got ${fromArg}`);
  process.exit(2);
}

// Imported only after the database check: importing db.ts opens the database and migrates it.
const { UNEXPLAINED_FLOWS_START_MONTH, UNEXPLAINED_FLOWS_TOLERANCE_CLP, monthsWithEveryCartola, unexplainedFlowsByMonth } =
  await import("../src/flowsUnexplained.js");
const { chileCalendarTodayYmd } = await import("../src/chileDate.js");

const currentMonth = chileCalendarTodayYmd().slice(0, 7);
const months = unexplainedFlowsByMonth().filter((m) => m.month < currentMonth && (fromArg == null || m.month >= fromArg));
const onFile = monthsWithEveryCartola(months.map((m) => m.month));
const rows = months.map((m) => ({
  ...m,
  cartolas_on_file: onFile.has(m.month),
  beyond_tolerance: Math.abs(m.residual) > UNEXPLAINED_FLOWS_TOLERANCE_CLP,
}));

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ tolerance_clp: UNEXPLAINED_FLOWS_TOLERANCE_CLP, start_month: UNEXPLAINED_FLOWS_START_MONTH, rows }, null, 2));
} else {
  const fmt = (n: number) => Math.round(n).toString().padStart(12);
  console.log(`tolerance ${UNEXPLAINED_FLOWS_TOLERANCE_CLP} CLP; start month on file: ${UNEXPLAINED_FLOWS_START_MONTH ?? "(none chosen)"}`);
  console.log(`${"month".padEnd(8)} ${"sin explicar".padStart(12)} ${"cash fx".padStart(12)} ${"known".padStart(12)} ${"residual".padStart(12)}  cartolas  off`);
  for (const r of rows) {
    console.log(
      `${r.month.padEnd(8)} ${fmt(r.cash_unexplained)} ${fmt(r.cash_fx)} ${fmt(r.known_costs)} ${fmt(r.residual)}  ${(r.cartolas_on_file ? "yes" : "no").padEnd(8)}  ${r.beyond_tolerance ? "*" : ""}`
    );
  }
  // The latest month after which every judged month is within the tolerance: a start-month candidate.
  let candidate: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r == null) continue;
    if (r.cartolas_on_file && r.beyond_tolerance) break;
    candidate = r.month;
  }
  console.log(`months listed ${rows.length}, beyond tolerance ${rows.filter((r) => r.beyond_tolerance).length}`);
  console.log(`earliest month from which every month with its cartolas is within tolerance: ${candidate ?? "(none)"}`);
}
