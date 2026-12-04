-- A run of one unit of a poll, started by hand (docs/ingest-diagnostics-plan.md, part 4): its kind
-- is 'unit' and it names the poll and the unit it ran. It is a run of its own, never a slot, so no
-- poll's decision, badge or previous-run read sees it. The kind CHECK cannot be altered, so the
-- table is rebuilt: every column is listed, in the order the migrations added them.
CREATE TABLE ingest_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('nightly', 'hourly', 'unit')),
  poll TEXT CHECK (poll IN ('nightly', 'hourly')),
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
  id, kind, slot_at, status, reason, requested_at, started_at, finished_at, exit_code, failed_steps, steps_json, error,
  santander_request, santander_request_reason, santander_outcome, santander_note, santander_state_json, activity, dry_run, job_id,
  metlife_request, metlife_request_reason, lider_request, lider_request_reason, lider_outcome, lider_note, lider_state_json,
  recorded_at, units_json, planned_units_json, progress_json
)
SELECT
  id, kind, slot_at, status, reason, requested_at, started_at, finished_at, exit_code, failed_steps, steps_json, error,
  santander_request, santander_request_reason, santander_outcome, santander_note, santander_state_json, activity, dry_run, job_id,
  metlife_request, metlife_request_reason, lider_request, lider_request_reason, lider_outcome, lider_note, lider_state_json,
  recorded_at, units_json, planned_units_json, progress_json
FROM ingest_runs;

UPDATE sqlite_sequence SET seq = max(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'ingest_runs'), 0)) WHERE name = 'ingest_runs_new';

DROP TABLE ingest_runs;

ALTER TABLE ingest_runs_new RENAME TO ingest_runs;

CREATE INDEX idx_ingest_runs_recorded ON ingest_runs (kind, recorded_at) WHERE recorded_at IS NOT NULL
