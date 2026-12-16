-- Check logs for three figures a source states against the app's own (docs/invariant-checks-plan.md
-- wave 2), each judged by the shared two-read rule (differenceStreak.ts). Like the broker check logs
-- (migrations 431, 432) they are read only by their checks, so their writes stay out of the change
-- log (markInputTriggers.ts UNLOGGED_TABLES).
--
-- The lender's stated credit balance against the ledger's newest balance on the read's Chile day
-- (mortgageLenderStatementApply.ts): diff = ledger − lender, in the loan's currency (UF).
CREATE TABLE mortgage_lender_balance_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  lender TEXT NOT NULL,
  read_at TEXT NOT NULL,
  ledger_cuota TEXT NOT NULL,
  ledger_on TEXT NOT NULL,
  lender_balance REAL NOT NULL,
  ledger_balance REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX mortgage_lender_balance_reads_loan ON mortgage_lender_balance_reads (loan_account_id, id);
-- Fintual's goal figures per Chile day (fintualGoalChecks.ts): `shares` = ledger cuotas − Fintual's
-- shares, `nav` = goals-API nav − (shares valuation + cash in transit). One row per goal, check and
-- day: a later poll of the day replaces it, so a streak counts days, not polls.
CREATE TABLE fintual_goal_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL,
  check_kind TEXT NOT NULL CHECK (check_kind IN ('shares', 'nav')),
  read_ymd TEXT NOT NULL,
  stated REAL NOT NULL,
  app REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (account_id, check_kind, read_ymd)
);
-- The verdicts on an AFC read (unemploymentFundBalanceApply.ts), kept apart from the write-logged
-- `unemployment_fund_reads`: `cuotas` = the ledger's cuotas − the stated pesos ÷ the valor cuota,
-- `contribution_month` = months from the ledger's newest contribution period to the fund's.
CREATE TABLE unemployment_fund_verdicts (
  read_id INTEGER NOT NULL REFERENCES unemployment_fund_reads(id) ON DELETE CASCADE,
  check_kind TEXT NOT NULL CHECK (check_kind IN ('cuotas', 'contribution_month')),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  stated REAL NOT NULL,
  app REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  PRIMARY KEY (read_id, check_kind)
)
