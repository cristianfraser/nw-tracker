-- The cuotas a pension account held before its first certificate's window, as one movement
-- (pensionAccountCertificatesApply.ts): derived from the balance the fund states, never printed as a
-- row by any certificate, so an earlier certificate makes it smaller.
CREATE TABLE pension_opening_movements (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  movement_id INTEGER NOT NULL UNIQUE REFERENCES movements(id) ON DELETE CASCADE
);
