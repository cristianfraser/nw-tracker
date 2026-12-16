/**
 * The cache canary's cold side (I5, `src/cacheCanary.ts`): builds the home bundle and the
 * overview-daily window for one unit with nothing cached and writes their past figures, with the
 * day and the change log's head, as JSON to `--out`. The server runs it on its own snapshot every
 * night; by hand, on a snapshot copy, it measures what a night costs:
 *
 *   NW_TRACKER_TEST_DB=<absolute path of a snapshot copy> BACKGROUND_JOBS_ENABLED=0 \
 *     /usr/bin/time -l npx tsx scripts/cache-canary.ts --unit=clp --today=YYYY-MM-DD --out=<file>
 *
 * (from `server/`). It refuses without `NW_TRACKER_TEST_DB`: importing db.ts applies the database's
 * pending migrations, and the canary never reads the live file.
 */
if (!process.env.NW_TRACKER_TEST_DB) {
  console.error("cache-canary: set NW_TRACKER_TEST_DB=<database> (a snapshot copy); it never opens the live database.");
  process.exit(2);
}
const arg = (name: string): string => {
  const v = process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (!v) {
    console.error(`cache-canary: --${name}= is required`);
    process.exit(2);
  }
  return v;
};
const unit = arg("unit");
const today = arg("today");
const out = arg("out");
if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) {
  console.error(`cache-canary: --today must be YYYY-MM-DD, got ${today}`);
  process.exit(2);
}

// Imported only after the database check: importing db.ts opens the database and migrates it.
const fs = await import("node:fs");
const { changeLogHeadId } = await import("../src/markInputChanges.js");
const { chileCalendarTodayYmd } = await import("../src/chileDate.js");
const { servedCanarySnapshot } = await import("../src/cacheCanary.js");

const head = changeLogHeadId();
const day = chileCalendarTodayYmd();
const started = Date.now();
const snapshot = day === today ? (await servedCanarySnapshot(unit, today)).snapshot : {};
fs.writeFileSync(out, JSON.stringify({ today: day, head, snapshot }));
console.log(
  `cache-canary: ${Object.keys(snapshot).length} past figures in ${unit} built cold in ${Date.now() - started} ms; ` +
    `heap ${Math.round(process.memoryUsage().heapUsed / 2 ** 20)} MB, rss ${Math.round(process.memoryUsage().rss / 2 ** 20)} MB`
);
