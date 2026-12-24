-- The days a bank's recent-movements listing of an account answered for (bankDataCoverage.ts): from the
-- day after its oldest row (its read day when it printed no older one) through the day it was read. One row per account and read day. Only the synthesized-payment check reads it, so it is not logged.
CREATE TABLE bank_listing_reads (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  read_on TEXT NOT NULL CHECK (read_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  listed_from TEXT NOT NULL CHECK (listed_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND listed_from <= read_on),
  PRIMARY KEY (account_id, read_on)
);
