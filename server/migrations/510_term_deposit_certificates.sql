-- Term deposits read from the bank's yearly certificates (termDeposits.ts), beside its receipts (472).
-- A certificate on file says its year is known in full, even with no deposit in it.
CREATE TABLE term_deposit_certificates (
  bank TEXT NOT NULL,
  year INTEGER NOT NULL,
  certificate_number TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (bank, year, certificate_number)
);

-- Each period a certificate lists, as stated: a deposit that renews has one per renewal.
CREATE TABLE term_deposit_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank TEXT NOT NULL,
  deposit_number TEXT NOT NULL,
  start_on TEXT NOT NULL CHECK (start_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  end_on TEXT NOT NULL CHECK (end_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND end_on > start_on),
  currency TEXT NOT NULL REFERENCES currencies(code),
  principal_minor INTEGER NOT NULL CHECK (principal_minor > 0),
  payout_minor INTEGER NOT NULL CHECK (payout_minor > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (bank, deposit_number, start_on)
);
