-- How a loan's cuota shows up at the bank, and which bank movements paid it (loanCuotaLinks.ts).
-- A matcher is declared by the person on the loan: the account that pays and the words the bank
-- prints, taken from a movement on file. A link is written when a movement is matched (or tied by
-- hand) and is the only thing that says a bank movement paid a loan; `refused` keeps a movement the
-- person untied from being matched again.
CREATE TABLE loan_cuota_matchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  paying_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  pattern TEXT NOT NULL CHECK (pattern <> ''),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (loan_account_id, paying_account_id, pattern)
);

CREATE TABLE loan_cuota_links (
  flow_id INTEGER PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('linked', 'refused')),
  link_source TEXT NOT NULL CHECK (link_source IN ('auto', 'manual')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_loan_cuota_links_loan ON loan_cuota_links (loan_account_id);
