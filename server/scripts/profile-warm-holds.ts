/**
 * How long each step of the dashboard warm holds the event loop — the freezes a request arriving
 * mid-warm waits behind. Runs a cold warm, then replays one change-log write (default a
 * `flow_categories` write row, which drops the metadata families) and warms again. Point it at a
 * copy of the DB (it applies pending migrations and writes one change-log row):
 *
 *   cd server && NW_TRACKER_TEST_DB=/path/to/copy.db BACKGROUND_JOBS_ENABLED=0 \
 *     npx tsx scripts/profile-warm-holds.ts [--table=flow_categories] [--top=25]
 */
import { ensureCacheFresh, setAggregationInvalidationListener } from "../src/cacheRegistry.js";
import { runDashboardCacheWarmSteps, describeCacheDrop } from "../src/dashboardCacheWarmer.js";
import { db } from "../src/db.js";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const table = arg("table") ?? "flow_categories";
const top = Number(arg("top") ?? 25);

async function warm(label: string): Promise<void> {
  const r = await runDashboardCacheWarmSteps();
  console.log(
    `\n== ${label}: bundles ${r.dashboardMs.toFixed(0)} ms, visited ${r.visitedPages} in ${r.visitedMs.toFixed(0)} ms, ` +
      `loop delay max ${r.loopDelayMaxMs.toFixed(0)} ms p99 ${r.loopDelayP99Ms.toFixed(0)} ms`
  );
  for (const [step, ms] of [...r.stepStallMs].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    console.log(`stall ${step.padEnd(46)} ${ms.toFixed(0).padStart(6)}`);
  }
  const rows = [...r.stepSyncMs].sort((a, b) => b[1].maxMs - a[1].maxMs).slice(0, top);
  for (const [step, h] of rows) {
    console.log(`${step.padEnd(52)} max ${h.maxMs.toFixed(0).padStart(6)}  total ${h.totalMs.toFixed(0).padStart(6)}`);
  }
}

async function main(): Promise<void> {
  if (!process.env.NW_TRACKER_TEST_DB) throw new Error("set NW_TRACKER_TEST_DB to a copy of the database");
  setAggregationInvalidationListener((_scope, report) => {
    if (report) console.log(describeCacheDrop(report));
  });
  await warm("cold");
  await warm("warm again (nothing dropped)");
  db.prepare(`INSERT INTO mark_input_changes (source, kind) VALUES (?, 'write')`).run(table);
  ensureCacheFresh();
  await warm(`after a ${table} write`);
}

void main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
