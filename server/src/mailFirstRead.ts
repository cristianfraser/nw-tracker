import { joinedFirstRead } from "nw-tracker-contracts";
import { db } from "./db.js";
import type { DailyRunStep } from "./dailyRunLog.js";

/**
 * The newest runs looked at. A step with a first read to end runs again within minutes, so it is
 * among them; one only the daily poll runs is not, so the newest daily polls are read too.
 */
const RUNS_READ = 60;
const DAILY_RUNS_READ = 2;

/** Reports older than this are of another first read: a source set up later starts its own count. */
const FIRST_READ_DAYS = 14;

type StepReports = { steps: string };

/** Each step by its newest report that says something: a step that failed before it could say counts by the one before. */
function newestReports(rows: readonly StepReports[]): Map<string, DailyRunStep["first_read"]> {
  const newest = new Map<string, DailyRunStep["first_read"]>();
  for (const row of rows) {
    // A step that ran twice in one run is listed twice, in order.
    // json-ok: a run's steps, stored from the parsed report or progress (ingestRuns.ts)
    for (const step of (JSON.parse(row.steps) as DailyRunStep[]).toReversed()) {
      if (newest.has(step.label) || (!step.ok && !step.first_read)) continue;
      newest.set(step.label, step.first_read);
    }
  }
  return newest;
}

const STEPS_SQL = `SELECT COALESCE(steps_json, json_extract(progress_json, '$.steps')) AS steps FROM ingest_runs`;
const REPORTED_SQL = `COALESCE(dry_run, 0) = 0 AND (steps_json IS NOT NULL OR progress_json IS NOT NULL)`;

/**
 * How much of the mailbox's history the mail steps have read (`ingestRunStepSchema.first_read`), the
 * running run's included; null once no step is making its first read. The steps whose first read ended
 * count whole while another's goes on: left out, the count fell each time one ended. A dry run, which
 * remembers nothing, counts for nothing.
 */
export function mailFirstReadMonths(): { done: number; total: number } | null {
  const recent = db
    .prepare(
      `${STEPS_SQL}
       WHERE (id IN (SELECT id FROM ingest_runs ORDER BY id DESC LIMIT ?)
              OR id IN (SELECT id FROM ingest_runs WHERE kind = 'nightly' AND steps_json IS NOT NULL ORDER BY id DESC LIMIT ?))
         AND ${REPORTED_SQL}
       ORDER BY id DESC`
    )
    .all(RUNS_READ, DAILY_RUNS_READ) as StepReports[];
  if (!recent.some((r) => r.steps.includes('"first_read"'))) return null;
  const newest = newestReports(recent);
  if (![...newest.values()].some((m) => m && m.done < m.total)) return null;
  const reads = new Map<string, { done: number; total: number }>();
  const reporting = db
    .prepare(`${STEPS_SQL} WHERE slot_at >= ? AND ${REPORTED_SQL} AND COALESCE(steps_json, progress_json) LIKE '%"first_read"%' ORDER BY id DESC`)
    .all(new Date(Date.now() - FIRST_READ_DAYS * 86_400_000).toISOString()) as StepReports[];
  for (const [label, read] of newestReports(reporting)) {
    if (!read) continue;
    // A later good run that says nothing of a first read had none left to make.
    reads.set(label, newest.has(label) && !newest.get(label) ? { done: read.total, total: read.total } : read);
  }
  return joinedFirstRead([...reads.values()]);
}
