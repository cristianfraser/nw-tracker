-- History a cartola account's bank documents do not hold (bankHistoryGaps.ts): the calendar months
-- with no cartola between two cartolas on file. The bank states the balance on both sides (the
-- closing of the cartola before, the opening of the one after), so the gap's net is exact and its
-- movements are unknown. `movement_id` is the gap's balancing entry (`flow_kind` 'history_gap'): what
-- of that net no movement on file explains, so the ledger stays a sum of its rows. A gap is
-- rewritten when a missing cartola arrives (smaller, or closed: `closed_at`, the entry gone).
CREATE TABLE bank_history_gaps (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- The first day after the earlier cartola's closing day, and the day whose closing balance opens the later one.
  from_day TEXT NOT NULL CHECK (from_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  to_day TEXT NOT NULL CHECK (to_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND to_day >= from_day),
  first_missing_month TEXT NOT NULL CHECK (first_missing_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  last_missing_month TEXT NOT NULL CHECK (last_missing_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND last_missing_month >= first_missing_month),
  balance_before_minor INTEGER NOT NULL CHECK (typeof(balance_before_minor) = 'integer'),
  balance_after_minor INTEGER NOT NULL CHECK (typeof(balance_after_minor) = 'integer'),
  currency TEXT NOT NULL REFERENCES currencies(code),
  movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  -- The document whose import showed the gap, and the one whose import ended it.
  detected_by TEXT NOT NULL,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_by TEXT,
  closed_at TEXT,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  CHECK (closed_at IS NULL OR movement_id IS NULL)
);

CREATE UNIQUE INDEX bank_history_gaps_open ON bank_history_gaps (account_id, from_day) WHERE closed_at IS NULL;
CREATE INDEX bank_history_gaps_movement ON bank_history_gaps (movement_id);

-- Movements written from mail that happened inside an open gap: the bank's balances on both sides of
-- the gap already hold them, so they count in the sums held to a bank document (bankListedMovements.ts)
-- and the gap's entry leaves them out.
CREATE TABLE bank_history_gap_movements (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  gap_id INTEGER NOT NULL REFERENCES bank_history_gaps(id) ON DELETE CASCADE,
  PRIMARY KEY (movement_id, gap_id)
);
CREATE INDEX bank_history_gap_movements_gap ON bank_history_gap_movements (gap_id);
