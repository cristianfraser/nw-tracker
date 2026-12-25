-- Which kind of document a waiting reading is (`mortgage.lender_statement`, or `mortgage.loan_facts` of any other lender).
ALTER TABLE mortgage_lender_readings ADD COLUMN kind TEXT NOT NULL DEFAULT 'mortgage.lender_statement';

-- A prepayment a person typed, kept until the ledger reaches its day (loanFillForward.ts): the cuotas
-- before it come from the lender. The row is deleted when the ledger takes it. The flow is the bank
-- debit it was typed for, when one was confirmed.
CREATE TABLE loan_stated_prepayments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id INTEGER UNIQUE REFERENCES loan_prepayment_ties(flow_id) ON DELETE CASCADE,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  payment_currency TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  capital_minor INTEGER CHECK (typeof(capital_minor) = 'integer' OR capital_minor IS NULL),
  interest_minor INTEGER CHECK (typeof(interest_minor) = 'integer' OR interest_minor IS NULL),
  charge_minor INTEGER CHECK (typeof(charge_minor) = 'integer' OR charge_minor IS NULL),
  loan_currency TEXT NOT NULL REFERENCES currencies(code),
  balance_after_minor INTEGER CHECK (typeof(balance_after_minor) = 'integer' OR balance_after_minor IS NULL),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((capital_minor IS NULL) = (interest_minor IS NULL) AND (capital_minor IS NULL) = (charge_minor IS NULL))
);
