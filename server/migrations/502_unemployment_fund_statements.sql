-- The AFC's mailed statements as printed (unemploymentFundStatements.ts), one row per period: what an
-- account with no certificate of contributions is valued from. A corrected statement for a period
-- replaces the earlier one, by the day the fund made the document (`issued_on`).
CREATE TABLE unemployment_fund_statements (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  opened_on TEXT NOT NULL CHECK (opened_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  closed_on TEXT NOT NULL CHECK (closed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  issued_on TEXT CHECK (issued_on IS NULL OR issued_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  currency TEXT NOT NULL REFERENCES currencies(code),
  opening_minor INTEGER NOT NULL CHECK (typeof(opening_minor) = 'integer'),
  closing_minor INTEGER NOT NULL CHECK (typeof(closing_minor) = 'integer'),
  contributions_minor INTEGER NOT NULL CHECK (typeof(contributions_minor) = 'integer'),
  -- 1: the 2019 layout, whose contributions are its printed total less the solidarity fund's share,
  -- near the amount credited but not it: never checked against the certificate.
  contributions_derived INTEGER NOT NULL DEFAULT 0 CHECK (contributions_derived IN (0, 1)),
  withdrawals_minor INTEGER NOT NULL CHECK (typeof(withdrawals_minor) = 'integer'),
  CHECK (opened_on < closed_on),
  UNIQUE (account_id, opened_on, closed_on)
);
-- The contributions a statement prints by month of payment.
CREATE TABLE unemployment_fund_statement_months (
  statement_id INTEGER NOT NULL REFERENCES unemployment_fund_statements(id) ON DELETE CASCADE,
  pay_month TEXT NOT NULL CHECK (pay_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer'),
  PRIMARY KEY (statement_id, pay_month)
) WITHOUT ROWID;
-- The movements written from the statements, never from the certificate: the certificate's own rows
-- take their place for the months it covers.
CREATE TABLE unemployment_fund_statement_movements (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  part TEXT NOT NULL CHECK (part IN ('contributions', 'withdrawal', 'brought_forward'))
);
