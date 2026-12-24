-- The installation's source switches as ingest last reported them (sourceSwitches.ts): one row per
-- source of `npm run setup`. No rows: ingest has no setup file, and every source counts as on.
-- Installation state, replaced whole by each run report, so it is not logged.
CREATE TABLE source_switches (
  source TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  reported_at TEXT NOT NULL
);
