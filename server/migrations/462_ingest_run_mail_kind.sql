-- The mail poll (docs/history/ingest-schedule-plan.md, wave 1): the mail commands run minutes after their
-- mail arrives, as runs of kind 'mail' (and unit runs of its units name poll 'mail'). The kind and
-- poll CHECKs cannot be altered, so the table is rebuilt, every column listed as in 416.
CREATE TABLE ingest_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('nightly', 'hourly', 'mail', 'unit')),
  poll TEXT CHECK (poll IN ('nightly', 'hourly', 'mail')),
  unit TEXT,
  slot_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'done', 'failed', 'lost', 'skipped', 'not_started')),
  reason TEXT NOT NULL,
  requested_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  exit_code INTEGER,
  failed_steps INTEGER,
  steps_json TEXT,
  error TEXT,
  santander_request TEXT CHECK (santander_request IN ('balance-poll', 'catch-up', 'payday')),
  santander_request_reason TEXT,
  santander_outcome TEXT CHECK (santander_outcome IN ('ok', 'failed', 'vetoed')),
  santander_note TEXT,
  santander_state_json TEXT,
  activity INTEGER,
  dry_run INTEGER,
  job_id INTEGER REFERENCES jobs (id),
  metlife_request TEXT CHECK (metlife_request IN ('quote', 'posted')),
  metlife_request_reason TEXT,
  lider_request TEXT CHECK (lider_request IN ('poll')),
  lider_request_reason TEXT,
  lider_outcome TEXT CHECK (lider_outcome IN ('ok', 'failed', 'turnstile', 'vetoed')),
  lider_note TEXT,
  lider_state_json TEXT,
  recorded_at TEXT,
  units_json TEXT,
  planned_units_json TEXT,
  progress_json TEXT,
  UNIQUE (kind, slot_at),
  CHECK ((kind = 'unit') = (poll IS NOT NULL AND unit IS NOT NULL)),
  CHECK (kind = 'unit' OR (poll IS NULL AND unit IS NULL))
);

INSERT INTO ingest_runs_new (
  id, kind, poll, unit, slot_at, status, reason, requested_at, started_at, finished_at, exit_code, failed_steps, steps_json, error,
  santander_request, santander_request_reason, santander_outcome, santander_note, santander_state_json, activity, dry_run, job_id,
  metlife_request, metlife_request_reason, lider_request, lider_request_reason, lider_outcome, lider_note, lider_state_json,
  recorded_at, units_json, planned_units_json, progress_json
)
SELECT
  id, kind, poll, unit, slot_at, status, reason, requested_at, started_at, finished_at, exit_code, failed_steps, steps_json, error,
  santander_request, santander_request_reason, santander_outcome, santander_note, santander_state_json, activity, dry_run, job_id,
  metlife_request, metlife_request_reason, lider_request, lider_request_reason, lider_outcome, lider_note, lider_state_json,
  recorded_at, units_json, planned_units_json, progress_json
FROM ingest_runs;

UPDATE sqlite_sequence SET seq = max(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'ingest_runs'), 0)) WHERE name = 'ingest_runs_new';

DROP TABLE ingest_runs;

ALTER TABLE ingest_runs_new RENAME TO ingest_runs;

CREATE INDEX idx_ingest_runs_recorded ON ingest_runs (kind, recorded_at) WHERE recorded_at IS NOT NULL
;

-- The hourly poll's mail units moved to the mail poll: a condition raised for one of them can no
-- longer be resolved by an hourly run (no hourly run has that unit), and a unit that kept its id
-- lost its mail steps, whose failed labels would never pass there again. Every open hourly unit
-- key is resolved; a real failure is raised again by the next hourly run. A queued unit run of a
-- moved unit names a unit the hourly table lost.
UPDATE app_messages SET resolved_at = datetime('now'), resolved_by = 'check'
WHERE resolved_at IS NULL AND condition_key LIKE 'ingest-unit:hourly:%';

UPDATE jobs SET status = 'superseded', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE kind = 'ingest.unit' AND status = 'queued'
  AND json_extract(payload_json, '$.poll') = 'hourly'
  AND json_extract(payload_json, '$.unit') IN ('mail', 'metlife-receipts', 'racional')
