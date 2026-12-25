-- The credits a person said are not a loan's: its figures never name that loan again (mortgageLenderReadings.ts).
CREATE TABLE loan_lender_credit_refusals (
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  lender TEXT NOT NULL,
  credit_number TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (loan_account_id, lender, credit_number)
);
