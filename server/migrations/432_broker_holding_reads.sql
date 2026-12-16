-- The shares a broker states per symbol, per read (`broker.holdings`), and the verdict against the
-- app's units of that stock traded against the broker's cash (brokerHoldings.ts). A check log like
-- `broker_balance_reads` (migration 431): read only by the check itself, so its writes stay out of
-- the change log (markInputTriggers.ts UNLOGGED_TABLES). `account_id` is null when no stock account
-- holds the symbol at this broker.
--
-- `list_compared_at` (here and on `broker_balance_reads`): when the broker's movement list was
-- compared with the ledger while this read's difference stood. A difference is reconciled until one
-- list was compared for it; a later read of the same difference carries the stamp forward.
CREATE TABLE broker_holding_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  source_ref TEXT NOT NULL,
  read_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  broker_shares REAL NOT NULL,
  app_units REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  list_compared_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX broker_holding_reads_symbol ON broker_holding_reads (broker, symbol, id);
ALTER TABLE broker_balance_reads ADD COLUMN list_compared_at TEXT
