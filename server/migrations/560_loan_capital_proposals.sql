-- What a prepayment took off the debt when no document of the lender states it, in the loan's currency,
-- and who said so (loanFillForward.ts): `confirmed`, the app worked it out of the fall of the debt and a
-- person said yes to that figure; `typed`, a person gave another one. On the prepayment that waits, the
-- figure too; on its ledger row only who said it, since the balances before and after give the figure.
ALTER TABLE loan_stated_prepayments ADD COLUMN capital_loan_minor INTEGER CHECK (typeof(capital_loan_minor) = 'integer' OR capital_loan_minor IS NULL);
ALTER TABLE loan_stated_prepayments ADD COLUMN capital_source TEXT CHECK (capital_source IN ('confirmed', 'typed')) CHECK ((capital_source IS NULL) = (capital_loan_minor IS NULL));
ALTER TABLE loan_payments ADD COLUMN capital_source TEXT CHECK (capital_source IN ('confirmed', 'typed'));
