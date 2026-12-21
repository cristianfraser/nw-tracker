-- Money in minor units, step 1 on the movements family's leaf tables (docs/history/money-integers-plan.md
-- §5.1): the F22 and 1040 settlements, the synthetic transfers, pending arrivals, the manual expense
-- and income entries and the mirror merges store <column>_minor INTEGER and keep the old name as a
-- generated column. Foreign keys are off (db.ts FOREIGN_KEYS_OFF_MIGRATIONS): expense_entries is
-- referenced by other tables. The hook does the rebuilds (migrationHooks/movementLeavesMinor437.ts).
SELECT 1
