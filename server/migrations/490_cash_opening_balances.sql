-- A broker cash account that spends money it never received on file (cashOpeningBalances.ts): the
-- money reached the broker before the oldest funding document. One row per account while that
-- holds: the funding document arriving deletes it. `movement_id` is the account's opening entry
-- (`flow_kind` 'opening_balance': a balance, no deposit), sized by `basis`: 'implied' (what the
-- account spent beyond what the documents brought in, a lower bound), 'broker_read' (the broker's
-- stated cash less the movements on file) or 'manual' (a person's entry, the only one that may
-- state the day the money was bought and the pesos paid). The row is derived from the ledger on
-- every settle; only the manual_* columns are a person's.
CREATE TABLE cash_opening_balances (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  -- The day the entry is dated: the account's first movement on file, or the day a person stated.
  first_day TEXT NOT NULL CHECK (first_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- The first day the documents on file spend more than they brought in; NULL when none does (a person's entry alone).
  shortfall_day TEXT CHECK (shortfall_day IS NULL OR shortfall_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  basis TEXT NOT NULL CHECK (basis IN ('implied', 'broker_read', 'manual')),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  manual_amount_minor INTEGER CHECK (manual_amount_minor IS NULL OR (typeof(manual_amount_minor) = 'integer' AND manual_amount_minor > 0)),
  manual_acquired_on TEXT CHECK (manual_acquired_on IS NULL OR manual_acquired_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- What a person paid for that money, in another currency than the account's (pesos for a dollar balance).
  manual_cost_minor INTEGER CHECK (manual_cost_minor IS NULL OR (typeof(manual_cost_minor) = 'integer' AND manual_cost_minor > 0)),
  manual_cost_currency TEXT REFERENCES currencies(code),
  -- The cash the broker's signed-in read stated, and the day of that read (brokerBalances.ts).
  broker_amount_minor INTEGER CHECK (broker_amount_minor IS NULL OR typeof(broker_amount_minor) = 'integer'),
  broker_read_day TEXT,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Closed: the amount was supplied (`broker_read`, `manual`). An open row is what the account's page marks.
  closed_by TEXT CHECK (closed_by IS NULL OR closed_by IN ('broker_read', 'manual')),
  closed_at TEXT,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  CHECK ((broker_amount_minor IS NULL) = (broker_read_day IS NULL)),
  CHECK ((manual_cost_minor IS NULL) = (manual_cost_currency IS NULL)),
  CHECK (manual_cost_minor IS NULL OR manual_acquired_on IS NOT NULL),
  CHECK (manual_amount_minor IS NOT NULL OR (manual_acquired_on IS NULL AND manual_cost_minor IS NULL))
);
CREATE INDEX cash_opening_balances_movement ON cash_opening_balances (movement_id);
