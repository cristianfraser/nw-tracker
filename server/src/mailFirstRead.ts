import { joinedFirstRead } from "nw-tracker-contracts";
import { db } from "./db.js";
import type { DailyRunStep } from "./dailyRunLog.js";

/**
 * The newest runs looked at. A step with a first read to end runs again within minutes, so it is
 * among them; one only the daily poll runs is not, so the newest daily polls are read too.
 */
const RUNS_READ = 60;
const DAILY_RUNS_READ = 2;

/**
 * How much of the mailbox's history the mail steps have read, over the steps still making their first
 * read (`ingestRunStepSchema.first_read`), each by its newest report, the running run's included; null
 * once none is. A step that failed before it could say counts by its report before, and a dry run,
 * which remembers nothing, by none.
 */
export function mailFirstReadMonths(): { done: number; total: number } | null {
  const rows = db
    .prepare(
      `SELECT COALESCE(steps_json, json_extract(progress_json, '$.steps')) AS steps
       FROM ingest_runs
       WHERE (id IN (SELECT id FROM ingest_runs ORDER BY id DESC LIMIT ?)
              OR id IN (SELECT id FROM ingest_runs WHERE kind = 'nightly' AND steps_json IS NOT NULL ORDER BY id DESC LIMIT ?))
         AND COALESCE(dry_run, 0) = 0 AND (steps_json IS NOT NULL OR progress_json IS NOT NULL)
       ORDER BY id DESC`
    )
    .all(RUNS_READ, DAILY_RUNS_READ) as { steps: string }[];
  if (!rows.some((r) => r.steps.includes('"first_read"'))) return null;
  const newest = new Map<string, DailyRunStep["first_read"]>();
  for (const row of rows) {
    // json-ok: a run's steps, stored from the parsed report or progress (ingestRuns.ts)
    for (const step of JSON.parse(row.steps) as DailyRunStep[]) {
      if (newest.has(step.label) || (!step.ok && !step.first_read)) continue;
      newest.set(step.label, step.first_read);
    }
  }
  return joinedFirstRead([...newest.values()].flatMap((m) => (m && m.done < m.total ? [m] : [])));
}
