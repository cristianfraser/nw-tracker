-- When a reading went into the ledger; NULL while it waits. It is kept then, so what was written from it
-- can be taken back and written again (loanLedgerRework.ts).
ALTER TABLE mortgage_lender_readings ADD COLUMN applied_at TEXT;
-- Who stated the balance after a payment (loanPaymentBalanceSource.ts): NULL for one the app worked out
-- (`balance_derived`) and for the rows written before this column, which nothing on file tells apart.
ALTER TABLE loan_payments ADD COLUMN balance_stated_by TEXT CHECK (balance_stated_by IN ('lender', 'person')) CHECK (balance_stated_by IS NULL OR balance_derived = 0);
-- The same, of a prepayment that waits; NULL when it has no balance.
ALTER TABLE loan_stated_prepayments ADD COLUMN balance_stated_by TEXT CHECK (balance_stated_by IN ('lender', 'person'));
UPDATE loan_stated_prepayments SET balance_stated_by = 'person' WHERE balance_after_minor IS NOT NULL;
