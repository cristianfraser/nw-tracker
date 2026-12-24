-- A position whose history starts before its first document (positionOpeningHoldings.ts): a
-- dividend or a sale dated before the first purchase on file, or a sale of more shares than the
-- documents account for, proves shares were held that no document states. One row per position
-- while that holds: the purchase's document arriving deletes it. `movement_id` is the position's opening entry (`flow_kind`
-- 'opening_units': shares only, no money), sized by `basis`: 'implied' (the shortfall of a sale,
-- a lower bound), 'broker_read' (the broker's stated shares less those on file) or 'manual' (a
-- person's entry, the only one that may state a purchase day and a cost). 'none' is evidence with
-- no share count (a dividend alone). The row is derived from the ledger on every settle; only the
-- manual_* columns are a person's.
CREATE TABLE position_opening_holdings (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  -- The broker cash account the position trades against: the opening entry counts as held there.
  cash_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  -- The earliest document that states shares (the first purchase on file); NULL with none.
  known_from_day TEXT CHECK (known_from_day IS NULL OR known_from_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  basis TEXT NOT NULL CHECK (basis IN ('none', 'implied', 'broker_read', 'manual')),
  units REAL NOT NULL DEFAULT 0 CHECK (units >= 0),
  movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  manual_units REAL CHECK (manual_units IS NULL OR manual_units > 0),
  manual_acquired_on TEXT CHECK (manual_acquired_on IS NULL OR manual_acquired_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  manual_cost_minor INTEGER CHECK (manual_cost_minor IS NULL OR (typeof(manual_cost_minor) = 'integer' AND manual_cost_minor >= 0)),
  manual_cost_currency TEXT REFERENCES currencies(code),
  -- The shares the broker's signed-in read stated, and the day of that read (brokerHoldings.ts).
  broker_units REAL CHECK (broker_units IS NULL OR broker_units >= 0),
  broker_read_day TEXT,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Closed: the documents now explain every share (`document`), or the count was supplied
  -- (`broker_read`, `manual`). An open row is what the position's page marks.
  closed_by TEXT CHECK (closed_by IS NULL OR closed_by IN ('broker_read', 'manual')),
  closed_at TEXT,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  CHECK ((broker_units IS NULL) = (broker_read_day IS NULL)),
  CHECK ((manual_cost_minor IS NULL) = (manual_cost_currency IS NULL)),
  CHECK (manual_units IS NOT NULL OR (manual_acquired_on IS NULL AND manual_cost_minor IS NULL))
);
CREATE INDEX position_opening_holdings_movement ON position_opening_holdings (movement_id);

-- What proved the earlier shares: the movement, and why it is proof.
CREATE TABLE position_opening_evidence (
  holding_id INTEGER NOT NULL REFERENCES position_opening_holdings(id) ON DELETE CASCADE,
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('dividend_before_first_purchase', 'sale_before_first_purchase', 'sale_exceeds_units')),
  day TEXT NOT NULL,
  -- Shares the movement proves were held and no document states (a sale's shortfall); NULL for a dividend.
  implied_units REAL,
  PRIMARY KEY (holding_id, movement_id)
);
CREATE INDEX position_opening_evidence_movement ON position_opening_evidence (movement_id);
