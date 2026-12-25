-- What a mortgage lender says a prepayment would cost if it were paid by a day («liquidación de
-- prepago»): a simulation, not a payment (loanCapitalPayments.ts). One prepayment can have several,
-- and one that was never paid stays here and moves nothing. `other_minor` and `unpaid_minor` are the
-- rows the ledger has no column for, and what was owed that day besides the prepayment.
CREATE TABLE mortgage_prepayment_simulations (
  id INTEGER PRIMARY KEY,
  lender TEXT NOT NULL,
  credit_number TEXT NOT NULL,
  quoted_on TEXT NOT NULL CHECK (quoted_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  kind TEXT NOT NULL CHECK (kind IN ('partial', 'total')),
  loan_currency TEXT NOT NULL REFERENCES currencies(code),
  original_loan_minor INTEGER NOT NULL CHECK (typeof(original_loan_minor) = 'integer'),
  capital_loan_minor INTEGER NOT NULL CHECK (typeof(capital_loan_minor) = 'integer' AND capital_loan_minor > 0),
  payment_currency TEXT NOT NULL REFERENCES currencies(code),
  capital_minor INTEGER NOT NULL CHECK (typeof(capital_minor) = 'integer' AND capital_minor > 0),
  commission_minor INTEGER NOT NULL CHECK (typeof(commission_minor) = 'integer'),
  interest_minor INTEGER NOT NULL CHECK (typeof(interest_minor) = 'integer'),
  other_minor INTEGER NOT NULL CHECK (typeof(other_minor) = 'integer'),
  unpaid_minor INTEGER NOT NULL CHECK (typeof(unpaid_minor) = 'integer'),
  total_minor INTEGER NOT NULL CHECK (typeof(total_minor) = 'integer' AND total_minor > 0),
  message_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (lender, credit_number, quoted_on, kind, capital_loan_minor, total_minor)
);

-- A bank debit the person confirmed as a prepayment of a loan from a simulation. While
-- `property_movement_id` is NULL its split waits for the lender's own figures: the ledger does not
-- have the payment yet. Set, it is the ledger row the debit became.
CREATE TABLE loan_prepayment_ties (
  flow_id INTEGER PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  simulation_id INTEGER REFERENCES mortgage_prepayment_simulations(id) ON DELETE SET NULL,
  property_movement_id INTEGER REFERENCES movements(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_loan_prepayment_ties_movement ON loan_prepayment_ties(property_movement_id);
