-- What a loan's cuotas are worked out by joins its stated fields: the months of grace, the number the
-- lender gives the first cuota after them, what it charges on beyond the balance it states, and whether
-- that is owed too. They take the place of the minimum's extra cuotas, a number fitted to the bank's minimums that no paper states: its
-- statements go. Nothing fills the new ones: the loan's page proposes them and a person confirms. The hook
-- (`migrationHooks/loanGrace575.ts`) installs the table's triggers again: what is owed now depends on it.
CREATE TABLE loan_field_statements_575 (
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('loan.starts_on', 'loan.original_principal', 'loan.balance_after_grace', 'loan.payment_type', 'loan.cuota_day', 'loan.grace_cuotas', 'loan.first_cuota_number', 'loan.charged_outside_balance', 'loan.outside_balance_owed', 'loan.agreed_payment', 'loan.term_cuotas', 'loan.annual_rate', 'loan.life_insurance_factor', 'loan.first_cuota_on')),
  -- `person`, or the lender's slug.
  source TEXT NOT NULL,
  amount_minor INTEGER CHECK (typeof(amount_minor) = 'integer' OR amount_minor IS NULL),
  currency TEXT REFERENCES currencies(code),
  day TEXT CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  number REAL,
  choice TEXT,
  -- The Chile day it was stated: the last reading's, or the day it was typed.
  stated_on TEXT NOT NULL,
  PRIMARY KEY (loan_account_id, field, source),
  CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  CHECK (CASE field
    WHEN 'loan.payment_type' THEN choice IS NOT NULL AND choice IN ('variable', 'fixed')
    WHEN 'loan.outside_balance_owed' THEN choice IS NOT NULL AND choice IN ('owed', 'not_owed')
    ELSE choice IS NULL END),
  CHECK ((amount_minor IS NOT NULL) + (day IS NOT NULL) + (number IS NOT NULL) + (choice IS NOT NULL) = 1)
);
INSERT INTO loan_field_statements_575 (loan_account_id, field, source, amount_minor, currency, day, number, choice, stated_on)
  SELECT loan_account_id, field, source, amount_minor, currency, day, number, choice, stated_on FROM loan_field_statements
  WHERE field <> 'loan.minimum_extra_cuotas';
DROP TABLE loan_field_statements;
ALTER TABLE loan_field_statements_575 RENAME TO loan_field_statements;
