-- The bank line a broker's mail was matched to, as the bank printed it (brokerMailTransfers.ts): while
-- the bank's documents do not answer for every day such a line may have, one listed later may fit the
-- mail too, and the match is judged again. The line's own text gives it back its row when it is undone.
CREATE TABLE broker_transfer_lines (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  broker TEXT NOT NULL CHECK (broker <> ''),
  mail_day TEXT NOT NULL,
  first_day TEXT NOT NULL,
  last_day TEXT NOT NULL,
  -- The bank's day of the line, and the day its row was stored on (earlier for one read before the bank's day).
  bank_day TEXT NOT NULL,
  stored_day TEXT NOT NULL,
  description TEXT NOT NULL,
  document_no TEXT NOT NULL
);
