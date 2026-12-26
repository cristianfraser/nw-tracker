-- What a broker's split notice stated of one position (brokerSplitNotifications.ts): the shares it
-- held at that broker before the split and after it. The position's `stock_split` movement is always
-- derived from the ledger (stockSplitRows.ts); this is the document's own count, never rewritten by
-- the derivation, so a ledger that stops agreeing with it is reported (splitNoticeCondition.ts).
CREATE TABLE equity_split_notices (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- The broker, as its cash account: a position's shares are told apart by it.
  cash_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- The recorded split's ex-date (equity_splits), which may not be the day of the notice.
  ex_date TEXT NOT NULL CHECK (ex_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  units_before REAL NOT NULL CHECK (units_before > 0),
  units_after REAL NOT NULL CHECK (units_after > 0),
  message_id TEXT NOT NULL,
  PRIMARY KEY (account_id, cash_account_id, ex_date)
);
CREATE INDEX equity_split_notices_cash ON equity_split_notices (cash_account_id);

-- The day a person typed their count of a position's earlier shares (positionOpeningHoldings.ts). A
-- count with no purchase day is in the shares of the day it was typed, so a split between the two
-- leaves it ambiguous. NULL for an entry from before this column.
ALTER TABLE position_opening_holdings ADD COLUMN manual_stated_on TEXT CHECK (manual_stated_on IS NULL OR manual_stated_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]');
