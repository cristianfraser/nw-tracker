-- Money in minor units, step 1 on the card statements and their lines (docs/history/money-integers-plan.md
-- §5.1): the header amounts and a line's amount and cuota amount store <column>_minor INTEGER and keep
-- the old name as a generated column; amount_orig stays a decimal (orig_currency is any code the
-- bank prints, not a currencies row). Foreign keys are off (db.ts FOREIGN_KEYS_OFF_MIGRATIONS): both
-- tables are referenced by cascading children. The hook does the rebuilds
-- (migrationHooks/cardStatementsMinor436.ts).
SELECT 1
