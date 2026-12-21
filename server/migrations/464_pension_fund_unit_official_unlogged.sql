-- The SP's official AFP valor cuota (`pension_fund_unit_official`) is read only by the AFP sync,
-- its stale rule and the demo generator: the accounts are valued from the display rows the sync
-- derives into `fund_unit_daily`, which log their own dated mark rows. Its writes no longer enter
-- the change log, where each one was an undated write row of a market table that dropped the whole
-- history tier on every AFP sync (markInputTriggers.ts UNLOGGED_TABLES).
DROP TRIGGER IF EXISTS write_log_pension_fund_unit_official_ai;
DROP TRIGGER IF EXISTS write_log_pension_fund_unit_official_ad;
DROP TRIGGER IF EXISTS write_log_pension_fund_unit_official_au;
