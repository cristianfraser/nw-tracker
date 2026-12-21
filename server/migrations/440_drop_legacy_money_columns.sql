-- Money in minor units, step 3: the legacy decimal columns go (docs/history/money-integers-plan.md); the
-- triggers and the index that still read them move to the stored coins first, in the hook
-- (migrationHooks/dropLegacyMoney440.ts).
SELECT 1;
