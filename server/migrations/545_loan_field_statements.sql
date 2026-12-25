-- What a person and a lender each say of a loan, one row per field and source (the field set is
-- `mortgageFields.ts` in the contracts). Both are kept: the lender's is the one read, and a difference is a
-- condition for a person, never a silent overwrite. The figures the ledger itself holds (its opening
-- row, its payments) are not repeated here for a person; a lender's own word on them is.
CREATE TABLE loan_field_statements (
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('loan.starts_on', 'loan.original_principal', 'loan.balance_after_grace', 'loan.term_cuotas', 'loan.annual_rate', 'loan.first_cuota_on')),
  -- `person`, or the lender's slug.
  source TEXT NOT NULL,
  amount_minor INTEGER CHECK (typeof(amount_minor) = 'integer' OR amount_minor IS NULL),
  currency TEXT REFERENCES currencies(code),
  day TEXT CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  number REAL,
  -- The Chile day it was stated: the last reading's, or the day it was typed.
  stated_on TEXT NOT NULL,
  PRIMARY KEY (loan_account_id, field, source),
  CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  CHECK ((amount_minor IS NOT NULL) + (day IS NOT NULL) + (number IS NOT NULL) = 1)
);
