-- The statements of a foreign-currency bank account («CUENTA CORRIENTE ME») on file, and what each
-- line of one is in the ledger (foreignAccountStatements.ts). A line stays tied to its movement
-- through whatever the movement becomes: a wire, a card payment.
CREATE TABLE foreign_account_statements (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  document TEXT NOT NULL,
  period_from TEXT NOT NULL CHECK (period_from GLOB '????-??-??'),
  period_to TEXT NOT NULL CHECK (period_to GLOB '????-??-??'),
  opening_minor INTEGER NOT NULL CHECK (typeof(opening_minor) = 'integer'),
  closing_minor INTEGER NOT NULL CHECK (typeof(closing_minor) = 'integer'),
  -- What it printed, so the same statement sent again is told from another one of its period.
  content_sha256 TEXT NOT NULL,
  -- The money held before the first statement on file, until an earlier one arrives.
  opening_movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (period_from <= period_to),
  UNIQUE (account_id, period_to)
);

CREATE TABLE foreign_account_statement_rows (
  statement_id INTEGER NOT NULL REFERENCES foreign_account_statements(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  posted_on TEXT NOT NULL CHECK (posted_on GLOB '????-??-??'),
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor <> 0),
  -- The payment order an incoming wire's line names (`incoming_wire_notices.reference`).
  wire_reference TEXT CHECK (wire_reference <> ''),
  -- A transfer between two such accounts is a line of each one's statement.
  movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  PRIMARY KEY (statement_id, position)
) WITHOUT ROWID;
CREATE INDEX idx_foreign_account_statement_rows_movement ON foreign_account_statement_rows (movement_id);

-- A foreign account's debit that paid a card's debt in the same currency (foreignCardPayments.ts),
-- and what proved it: the card's payment line or header, or the ABONO total of the statement that closed
-- on `credited_on`. One proof proves one payment.
CREATE TABLE foreign_card_payments (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  card_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  proof TEXT NOT NULL CHECK (proof IN ('payment', 'statement_total')),
  credited_on TEXT NOT NULL CHECK (credited_on GLOB '????-??-??'),
  UNIQUE (card_account_id, currency, amount_minor, proof, credited_on)
);
