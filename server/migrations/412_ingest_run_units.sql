-- The run's shape (docs: ingest-protocol.md «The run protocol»): the units the poll declared, with
-- their stage, the units each waits for and what became of it, as the feeder reported them (JSON
-- array of `ingestRunUnitSchema`). Null for a run from a feeder before the run shape, a lost run
-- and a skipped slot; each step in `steps_json` names its unit then.
ALTER TABLE ingest_runs ADD COLUMN units_json TEXT
