-- The order the home «Últimos movimientos» was served in, kept 7 days so a reordering of rows that
-- were already listed can be proven afterwards (latestMovementOrderLog.ts). A snapshot is one
-- distinct order (an unchanged order is not recorded again); its rows carry every input of the
-- order key (latestMovementOrder.ts). Both tables are unlogged bookkeeping (markInputTriggers.ts).

CREATE TABLE latest_movement_order_snapshots (
  id INTEGER PRIMARY KEY,
  taken_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('request', 'warm')),
  app_commit TEXT,
  row_count INTEGER NOT NULL
);

CREATE INDEX idx_latest_movement_order_snapshots_taken_at ON latest_movement_order_snapshots(taken_at);

CREATE TABLE latest_movement_order_snapshot_rows (
  snapshot_id INTEGER NOT NULL REFERENCES latest_movement_order_snapshots(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  arrival_key TEXT NOT NULL,
  label TEXT NOT NULL,
  row_on TEXT NOT NULL,
  stamped INTEGER NOT NULL CHECK (stamped IN (0, 1)),
  batch_at_ms INTEGER,
  stamp_at_ms INTEGER,
  stamp_seq INTEGER,
  happened_ms INTEGER,
  tie INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, position)
);
