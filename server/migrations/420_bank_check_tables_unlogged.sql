-- The bank check log (the cupo and balance captures, snapshots and verdicts the hourly Santander
-- poll writes) is read only by the ingest checks, never by a cached payload: its writes no longer
-- enter the change log, so an hourly check drops no cache and makes no open tab refetch
-- (markInputTriggers.ts UNLOGGED_TABLES).
DROP TRIGGER IF EXISTS write_log_bank_account_balance_checks_ai;
DROP TRIGGER IF EXISTS write_log_bank_account_balance_checks_ad;
DROP TRIGGER IF EXISTS write_log_bank_account_balance_checks_au;
DROP TRIGGER IF EXISTS write_log_bank_account_balance_snapshots_ai;
DROP TRIGGER IF EXISTS write_log_bank_account_balance_snapshots_ad;
DROP TRIGGER IF EXISTS write_log_bank_account_balance_snapshots_au;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_captures_ai;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_captures_ad;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_captures_au;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_checks_ai;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_checks_ad;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_checks_au;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_snapshots_ai;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_snapshots_ad;
DROP TRIGGER IF EXISTS write_log_cc_bank_cupo_snapshots_au;
