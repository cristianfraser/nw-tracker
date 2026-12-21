-- Money in minor units: a currency's minor_digits can no longer change, since stored amounts are
-- counts of its coins (docs/history/money-integers-plan.md); the trigger is created in the hook
-- (migrationHooks/currencyMinorDigitsFixed441.ts, text in moneySql.ts).
SELECT 1;
