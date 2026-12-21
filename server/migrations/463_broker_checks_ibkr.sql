-- IBKR joins the brokers the cash check and the movement-list compare name (docs/demo-triage-plan.md
-- §3, S1): its dollar cash is the `broker_cash` `ibkr|usd` account. The broker CHECKs cannot be
-- altered, so both tables are rebuilt, every column listed as they stand (431 + 432, 446). Nothing
-- references either table, and neither carries a trigger.
CREATE TABLE broker_balance_reads_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional', 'ibkr')),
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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  list_compared_at TEXT
);

INSERT INTO broker_balance_reads_new
  (id, broker, source_ref, read_at, currency, account_id, broker_cash, stated_json, stated_at, ledger_cash, diff, status, streak, created_at, list_compared_at)
SELECT id, broker, source_ref, read_at, currency, account_id, broker_cash, stated_json, stated_at, ledger_cash, diff, status, streak, created_at, list_compared_at
FROM broker_balance_reads;

DROP TABLE broker_balance_reads;

ALTER TABLE broker_balance_reads_new RENAME TO broker_balance_reads;

CREATE INDEX broker_balance_reads_account ON broker_balance_reads (account_id, currency, id);

CREATE TABLE broker_list_compares_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional', 'ibkr')),
  read_at TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  list_json TEXT,
  problems_json TEXT NOT NULL,
  written INTEGER NOT NULL,
  clean INTEGER NOT NULL CHECK (clean IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO broker_list_compares_new (id, broker, read_at, job_id, list_json, problems_json, written, clean, created_at)
SELECT id, broker, read_at, job_id, list_json, problems_json, written, clean, created_at
FROM broker_list_compares;

DROP TABLE broker_list_compares;

ALTER TABLE broker_list_compares_new RENAME TO broker_list_compares;

CREATE INDEX broker_list_compares_broker ON broker_list_compares (broker, id);
