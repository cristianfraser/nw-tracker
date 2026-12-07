-- One-row display settings that change which live price a figure reads, never what is stored
-- (docs/off-hours-prices-plan.md Phase 2). Unlogged: a switch picks another cache variant and
-- drops nothing (`UNLOGGED_TABLES` in markInputTriggers.ts).
CREATE TABLE display_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  off_hours_prices INTEGER NOT NULL DEFAULT 0 CHECK (off_hours_prices IN (0, 1)),
  updated_at TEXT
);
INSERT INTO display_settings (id, off_hours_prices) VALUES (1, 0);
