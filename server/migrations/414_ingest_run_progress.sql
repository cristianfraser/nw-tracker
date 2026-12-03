-- The run's latest progress snapshot (docs: ingest-protocol.md «The run's shape»): where each planned
-- unit stands, the steps that ended and the ones running, sent by the feeder while the run goes on
-- (`POST /api/ingest/runs/<id>/progress`, one `ingestRunProgressSchema` object, kept only if its
-- `seq` is above the stored one), so the Activity page can draw a run in flight live. Read only
-- while the run is in flight, with `planned_units_json`. Null until the first snapshot.
ALTER TABLE ingest_runs ADD COLUMN progress_json TEXT
