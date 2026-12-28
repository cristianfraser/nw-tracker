-- A split notice that states more shares than the ledger holds waits for the earlier trades from the day it was first
-- read (brokerSplitNotifications.ts). The hook (`orderOfArrival599.ts`) brings the flows of movements restated in place
-- up to date, and gives the transfers written before their bank line the counterpart that line prints.
CREATE TABLE equity_split_notices_waiting (
  message_id TEXT PRIMARY KEY,
  first_read_on TEXT NOT NULL CHECK (first_read_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')
) WITHOUT ROWID;
