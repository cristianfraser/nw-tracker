-- A lender's receipt no longer names a card or plants a charge: it points at the bank movement that
-- paid it (its flow), found among the card and account lines (mortgageReceiptCharges.ts). NULL while
-- none is on file. The receipts on file keep their facts and are matched at the next link sync.
CREATE TABLE mortgage_payment_receipts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lender TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount_clp INTEGER NOT NULL CHECK (amount_clp > 0),
  credit_number TEXT NOT NULL,
  dividend_number TEXT NOT NULL,
  due_on TEXT NOT NULL CHECK (due_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  message_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (lender, transaction_id)
);
INSERT INTO mortgage_payment_receipts_new
  (id, lender, transaction_id, paid_on, amount_clp, credit_number, dividend_number, due_on, message_id, created_at)
  SELECT id, lender, transaction_id, paid_on, amount_clp, credit_number, dividend_number, due_on, message_id, created_at
  FROM mortgage_payment_receipts;
DROP TABLE mortgage_payment_receipts;
ALTER TABLE mortgage_payment_receipts_new RENAME TO mortgage_payment_receipts;
CREATE UNIQUE INDEX idx_mortgage_payment_receipts_flow ON mortgage_payment_receipts(flow_id) WHERE flow_id IS NOT NULL;

-- The receipt's payload lost its card, so a mail sent again would read as another document. What it
-- states is still held to the stored receipt, field by field.
DELETE FROM ingest_documents WHERE kind = 'mortgage.payment_receipt';

-- Readings of a lender's portal that no loan on file takes yet (mortgageLenderReadings.ts): they are
-- applied, and go, once the loan is known.
CREATE TABLE mortgage_lender_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lender TEXT NOT NULL,
  credit_number TEXT NOT NULL,
  read_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  waiting_reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (lender, credit_number, read_at)
);

-- 1 where the app worked the balance out (from the next or the previous one and the capital paid): the
-- lender's own takes its place when it states it (loanPaymentBalanceSource.ts).
ALTER TABLE loan_payments ADD COLUMN balance_derived INTEGER NOT NULL DEFAULT 0 CHECK (balance_derived IN (0, 1));

-- Which loan a lender's credit is, for a loan created by hand: written once the lender's own figures
-- close on the loan's ledger. An imported loan is named by its `lender_pattern` role instead.
CREATE TABLE loan_lender_credits (
  loan_account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  lender TEXT NOT NULL,
  credit_number TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (lender, credit_number)
);
