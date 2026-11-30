-- Runtime state that used to be read back from `app_messages` by title moves to structured homes,
-- so message text is provenance only and messages can be pruned by age alone.
--
-- `ingest_runs.recorded_at`: when the run's outcome was recorded as a run of the ledger (the report
-- of a non-dry run received, or the run written off as lost). The nightly repeat skip, the days
-- since the last successful nightly and the hourly poll's badge rule read it (`ingestRuns.ts`).
-- Backfilled from the report's finish (a lost run: when its job was written off).
ALTER TABLE ingest_runs ADD COLUMN recorded_at TEXT;
UPDATE ingest_runs SET recorded_at = finished_at
  WHERE status IN ('done', 'failed') AND COALESCE(dry_run, 0) = 0 AND finished_at IS NOT NULL;
UPDATE ingest_runs SET recorded_at = COALESCE((SELECT j.finished_at FROM jobs j WHERE j.id = ingest_runs.job_id), requested_at, slot_at)
  WHERE status = 'lost';
CREATE INDEX IF NOT EXISTS idx_ingest_runs_recorded ON ingest_runs (kind, recorded_at) WHERE recorded_at IS NOT NULL;

-- The last run of a named scheduled job that has no run table of its own (`scheduledJobRuns.ts`):
-- the global market sync (`global_sync`, shown as «last sync» on the sync panel). Machine
-- bookkeeping, no write-log triggers. Backfilled from the newest «Sync» log row.
CREATE TABLE IF NOT EXISTS scheduled_job_last_runs (
  job TEXT PRIMARY KEY,
  last_run_at TEXT NOT NULL
);
INSERT INTO scheduled_job_last_runs (job, last_run_at)
  SELECT 'global_sync', created_at FROM app_messages WHERE kind = 'log' AND title = 'Sync'
  ORDER BY created_at DESC, id DESC LIMIT 1;

-- The failed steps of a run message (migration 381) are read from the run itself now (`steps_json`).
DROP TABLE IF EXISTS app_message_failed_steps
