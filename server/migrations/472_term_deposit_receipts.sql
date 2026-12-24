-- Term deposits read from the bank's receipts (termDeposits.ts). The receipts are stored as the bank
-- states them; the deposit account's rows and daily marks are derived from them.
CREATE TABLE term_deposit_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank TEXT NOT NULL,
  deposit_number TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('opened', 'collected')),
  currency TEXT NOT NULL REFERENCES currencies(code),
  principal_minor INTEGER NOT NULL CHECK (principal_minor > 0),
  payout_minor INTEGER NOT NULL CHECK (payout_minor > 0),
  start_on TEXT NOT NULL CHECK (start_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  end_on TEXT NOT NULL CHECK (end_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND end_on > start_on),
  renewable INTEGER NOT NULL CHECK (renewable IN (0, 1)),
  message_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (bank, deposit_number, event)
);

-- The ledger rows derived from the receipts: a row here says the settle owns the movement and may restate it.
CREATE TABLE term_deposit_movements (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  bank TEXT NOT NULL,
  deposit_number TEXT NOT NULL,
  part TEXT NOT NULL CHECK (part IN ('principal', 'interest', 'payout')),
  UNIQUE (bank, deposit_number, part)
);
