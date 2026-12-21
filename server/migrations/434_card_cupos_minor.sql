-- Money in minor units, step 1 on the card cupos (docs/history/money-integers-plan.md §5.1): credit_card_cupos
-- stores amount_minor INTEGER (the cupo as a count of its currency's smallest coin) and keeps `amount`
-- as a generated column (amount_minor ÷ the currency's scale), so readers are unchanged. The hook does
-- the rebuild (migrationHooks/moneyMinorRebuild.ts): it refuses an amount that is no whole coin.
SELECT 1
