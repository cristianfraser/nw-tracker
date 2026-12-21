import { db } from "./db.js";

/**
 * The last run of a named scheduled job that keeps no run table of its own (migration 392,
 * `scheduled_job_last_runs`). Runtime state, never read from the job's log messages: those are
 * for people, and are pruned by age.
 */
export type ScheduledJobName = "global_sync" | "condition_triage_pick";

/** Records a run of `job` now (`datetime('now')`, UTC, the format `app_messages.created_at` holds). */
export function recordScheduledJobRun(job: ScheduledJobName): void {
  db.prepare(
    `INSERT INTO scheduled_job_last_runs (job, last_run_at) VALUES (?, datetime('now'))
     ON CONFLICT (job) DO UPDATE SET last_run_at = excluded.last_run_at`
  ).run(job);
}

/** When `job` last ran (`YYYY-MM-DD HH:MM:SS` UTC), or null when it never has. */
export function scheduledJobLastRunAt(job: ScheduledJobName): string | null {
  const row = db.prepare(`SELECT last_run_at FROM scheduled_job_last_runs WHERE job = ?`).get(job) as
    | { last_run_at: string }
    | undefined;
  return row?.last_run_at ?? null;
}
