-- How a loan's cuota is set joins what a person or a lender states of it: the payment type (its value
-- is a word, in `choice`), the cuota's day of the month, the extra cuotas of a variable payment's
-- minimum, and the agreed payment of a fixed one. The hook (`migrationHooks/loanPaymentType570.ts`)
-- installs the table's write log again and gives every loan with a ledger what the code used for all.
CREATE TABLE loan_field_statements_570 (
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('loan.starts_on', 'loan.original_principal', 'loan.balance_after_grace', 'loan.payment_type', 'loan.cuota_day', 'loan.minimum_extra_cuotas', 'loan.agreed_payment', 'loan.term_cuotas', 'loan.annual_rate', 'loan.life_insurance_factor', 'loan.first_cuota_on')),
  -- `person`, or the lender's slug.
  source TEXT NOT NULL,
  amount_minor INTEGER CHECK (typeof(amount_minor) = 'integer' OR amount_minor IS NULL),
  currency TEXT REFERENCES currencies(code),
  day TEXT CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  number REAL,
  choice TEXT CHECK (choice IN ('variable', 'fixed')),
  -- The Chile day it was stated: the last reading's, or the day it was typed.
  stated_on TEXT NOT NULL,
  PRIMARY KEY (loan_account_id, field, source),
  CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  CHECK ((field = 'loan.payment_type') = (choice IS NOT NULL)),
  CHECK ((amount_minor IS NOT NULL) + (day IS NOT NULL) + (number IS NOT NULL) + (choice IS NOT NULL) = 1)
);
INSERT INTO loan_field_statements_570 (loan_account_id, field, source, amount_minor, currency, day, number, stated_on)
  SELECT loan_account_id, field, source, amount_minor, currency, day, number, stated_on FROM loan_field_statements;
DROP TABLE loan_field_statements;
ALTER TABLE loan_field_statements_570 RENAME TO loan_field_statements;
