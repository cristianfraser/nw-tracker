-- A stated renewal of a deposit has rows of its own (termDeposits.ts): `renewed_on` is its day, '' for the
-- deposit's first principal, last interest and payout.
CREATE TABLE term_deposit_movements_new (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  bank TEXT NOT NULL,
  deposit_number TEXT NOT NULL,
  part TEXT NOT NULL CHECK (part IN ('principal', 'interest', 'payout')),
  renewed_on TEXT NOT NULL DEFAULT '' CHECK (renewed_on = '' OR renewed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  UNIQUE (bank, deposit_number, part, renewed_on)
);
INSERT INTO term_deposit_movements_new (movement_id, bank, deposit_number, part)
  SELECT movement_id, bank, deposit_number, part FROM term_deposit_movements;
DROP TABLE term_deposit_movements;
ALTER TABLE term_deposit_movements_new RENAME TO term_deposit_movements;

-- The transfers with checking that moved only what a renewal added or took out (termDepositDifferences.ts), and the
-- row of the deposit account whose pesos they were counted in before.
CREATE TABLE term_deposit_differences (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  row_movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE
);
CREATE INDEX idx_term_deposit_differences_row ON term_deposit_differences(row_movement_id);
