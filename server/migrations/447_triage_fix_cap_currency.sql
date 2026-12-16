-- The amount cap of an automatic kind of fix names its currency (docs/condition-triage-plan.md 4.4).
-- max_amount_minor counts coins of max_amount_currency, and an action in another currency is never
-- applied on its own. The seeded cap named no currency, so it is cleared: the user states one when
-- switching the kind to automatic.

ALTER TABLE triage_fix_patterns ADD COLUMN max_amount_currency TEXT REFERENCES currencies(code);
UPDATE triage_fix_patterns SET max_amount_minor = NULL WHERE max_amount_currency IS NULL;
