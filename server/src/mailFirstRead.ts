import { db } from "./db.js";
import type { DailyRunStep } from "./dailyRunLog.js";

/** The newest runs looked at: a day of polls, so a mail step only the daily one runs still counts. */
const RUNS_READ = 60;

/**
 * How much of the mailbox's history the mail steps have read, over the steps still making their first
 * read (`ingestRunStepSchema.first_read`), each by its newest report, the running run's included; null
 * once none is. A step that failed before it could say counts by its report before.
 */
export function mailFirstReadMonths(): { done: number; total: number } | null {
  const rows = db
    .prepare(
      `SELECT COALESCE(steps_json, json_extract(progress_json, '$.steps')) AS steps
       FROM (SELECT steps_json, progress_json FROM ingest_runs ORDER BY id DESC LIMIT ?)
       WHERE steps_json IS NOT NULL OR progress_json IS NOT NULL`
    )
    .all(RUNS_READ) as { steps: string }[];
  if (!rows.some((r) => r.steps.includes('"first_read"'))) return null;
  const newest = new Map<string, DailyRunStep["first_read"]>();
  for (const row of rows) {
    // json-ok: a run's steps, stored from the parsed report or progress (ingestRuns.ts)
    for (const step of JSON.parse(row.steps) as DailyRunStep[]) {
      if (newest.has(step.label) || (!step.ok && !step.first_read)) continue;
      newest.set(step.label, step.first_read);
    }
  }
  const underWay = [...newest.values()].filter((m) => m !== undefined && m.done < m.total);
  if (underWay.length === 0) return null;
  return underWay.reduce<{ done: number; total: number }>((sum, m) => ({ done: sum.done + (m?.done ?? 0), total: sum.total + (m?.total ?? 0) }), { done: 0, total: 0 });
}
