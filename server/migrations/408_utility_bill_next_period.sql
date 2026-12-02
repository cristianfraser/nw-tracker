-- utility.bill v2: the billing period a bill announces as next (ENEL prints only that one). The next
-- bill's own period is this one, so the server fills a bill's missing period from the bill before
-- it even when the two came in different sends. Rows stored before carry none until a send states it.

ALTER TABLE utility_bills ADD COLUMN next_period_from TEXT;
ALTER TABLE utility_bills ADD COLUMN next_period_to TEXT;
