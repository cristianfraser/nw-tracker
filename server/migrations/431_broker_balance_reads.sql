-- The cash a broker states, per read and currency (`broker.balances`), and the verdict against the
-- broker's cash ledger at that moment (brokerBalances.ts). A check log like the bank's (migration
-- 420): read only by the check itself, so its writes stay out of the change log
-- (markInputTriggers.ts UNLOGGED_TABLES).
CREATE TABLE broker_balance_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  source_ref TEXT NOT NULL,
  read_at TEXT NOT NULL,
  currency TEXT NOT NULL REFERENCES currencies(code),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  broker_cash REAL NOT NULL,
  stated_json TEXT NOT NULL,
  stated_at TEXT,
  ledger_cash REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX broker_balance_reads_account ON broker_balance_reads (account_id, currency, id)
