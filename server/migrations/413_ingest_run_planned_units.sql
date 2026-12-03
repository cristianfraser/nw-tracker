-- The run's planned shape (docs: ingest-protocol.md «The run's shape»): the units the poll declared,
-- with their stage and the units each waits for, sent by the feeder as soon as the poll declared
-- them (`POST /api/ingest/runs/<id>/shape`, JSON array of `ingestRunPlannedUnitSchema`), so the
-- Activity page can draw a run in flight whole. `units_json` stays the report's (with outcomes).
-- Null for a run whose feeder sent none (before the planned shape) and a skipped slot.
ALTER TABLE ingest_runs ADD COLUMN planned_units_json TEXT
