-- A pension fund is whatever code a document prints and a manager whatever the Superintendencia names:
-- the two tables that listed them take any.
CREATE TABLE pension_fund_unit_official_new (
  afp TEXT NOT NULL,
  fund TEXT NOT NULL CHECK (fund <> '' AND fund NOT GLOB '*[^A-Z0-9]*'),
  day TEXT NOT NULL,
  unit_value REAL NOT NULL CHECK (unit_value > 0),
  provisional INTEGER NOT NULL CHECK (provisional IN (0, 1)),
  fetched_at TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  PRIMARY KEY (afp, fund, day)
);
INSERT INTO pension_fund_unit_official_new (afp, fund, day, unit_value, provisional, fetched_at, currency)
  SELECT afp, fund, day, unit_value, provisional, fetched_at, currency FROM pension_fund_unit_official;
DROP TABLE pension_fund_unit_official;
ALTER TABLE pension_fund_unit_official_new RENAME TO pension_fund_unit_official;

CREATE TABLE pension_account_reads_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK (provider GLOB 'afp_?*'),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  source_ref TEXT NOT NULL,
  read_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
  new_rows INTEGER NOT NULL,
  inserted INTEGER NOT NULL,
  pending INTEGER NOT NULL,
  problems_json TEXT NOT NULL
);
INSERT INTO pension_account_reads_new
  (id, provider, account_id, source_ref, read_at, received_at, applied, new_rows, inserted, pending, problems_json)
  SELECT id, provider, account_id, source_ref, read_at, received_at, applied, new_rows, inserted, pending, problems_json
  FROM pension_account_reads;
DROP TABLE pension_account_reads;
ALTER TABLE pension_account_reads_new RENAME TO pension_account_reads;
CREATE INDEX pension_account_reads_provider_read_at ON pension_account_reads (provider, read_at);

-- One side of a move between fund managers that the other side has not been found for: what a manager's
-- certificate says left it (out) or reached it (in). No movement stands for it, so no money moves on a guess;
-- the row goes when the transfer is written (pensionManagerTransfers.ts).
CREATE TABLE pension_open_transfers (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuotas REAL NOT NULL CHECK (cuotas > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, direction, occurred_on)
);
