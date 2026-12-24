-- A broker's deposit mail and the checking line that already booked its money
-- (brokerDepositCheckingLines.ts): the line became the checking → broker transfer, and this row
-- says which mail it stands for. One mail, one movement, either way: a mail sent again finds its
-- movement here, and a line taken by one mail is no other mail's. Deleting the movement frees
-- the mail to be matched again.
CREATE TABLE broker_deposit_mail_claims (
  message_id TEXT PRIMARY KEY,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  movement_id INTEGER NOT NULL UNIQUE REFERENCES movements(id) ON DELETE CASCADE,
  claimed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
