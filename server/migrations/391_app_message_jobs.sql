-- A message written because of a queue job (docs/job-queue-plan.md) names it: the run report of an
-- ingest run, what applying the documents and tasks of that run found, «Job lost», the deploy's
-- outcome. The job queue page lists a job's messages under its row; a message no job caused (the
-- global sync, backups, late documents) has none. Jobs are never deleted at runtime, but should a
-- row go, its messages stay (they are pruned by their own retention, `pruneAppMessages`) and read as
-- unattached: ON DELETE SET NULL.
ALTER TABLE app_messages ADD COLUMN job_id INTEGER REFERENCES jobs (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_app_messages_job ON app_messages (job_id) WHERE job_id IS NOT NULL
