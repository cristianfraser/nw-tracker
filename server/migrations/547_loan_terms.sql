-- A loan's life-insurance factor joins the fields a person or a lender states of it, and with the
-- rate and the number of cuotas it is what the app computes each loan by (`loanTerms.ts`). The hook
-- (`migrationHooks/loanTerms547.ts`) gives every loan with a ledger the figures the code used for all
-- of them until now, installs the table's write log and drops the seeded `mortgage` benchmark, which
-- is each loan's own from here on.
CREATE TABLE loan_field_statements_547 (
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('loan.starts_on', 'loan.original_principal', 'loan.balance_after_grace', 'loan.term_cuotas', 'loan.annual_rate', 'loan.life_insurance_factor', 'loan.first_cuota_on')),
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
INSERT INTO loan_field_statements_547 (loan_account_id, field, source, amount_minor, currency, day, number, stated_on)
  SELECT loan_account_id, field, source, amount_minor, currency, day, number, stated_on FROM loan_field_statements;
DROP TABLE loan_field_statements;
ALTER TABLE loan_field_statements_547 RENAME TO loan_field_statements;
