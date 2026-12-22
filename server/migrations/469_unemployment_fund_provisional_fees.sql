-- Commission rows of the AFC ledger booked from the stated balance ahead of the cartola that will
-- state it (unemploymentFundProvisionalFees.ts). The row itself is a `cash_fee` movement, and a row here
-- says it is provisional: the import of a cartola deletes those dated through its closing.
-- Write-logged (hook): the flows lists show it.
CREATE TABLE unemployment_fund_provisional_fees (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  -- The read that showed the commission, agreeing with one priced on an earlier day.
  read_id INTEGER NOT NULL REFERENCES unemployment_fund_reads(id)
);
