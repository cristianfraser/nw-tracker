-- What the bank's deposit certificate states of the real interest (DJ 1890), beside the amounts already
-- stored. NULL on a certificate taken before this migration, until it is sent again (termDeposits.ts).
ALTER TABLE term_deposit_periods ADD COLUMN real_interest_minor INTEGER;
-- The certificate's own code of what the row is (03 is a term deposit).
ALTER TABLE term_deposit_periods ADD COLUMN origin TEXT;

-- The totals of the summary page, as positive amounts. First as earned, then updated to December.
ALTER TABLE term_deposit_certificates ADD COLUMN currency TEXT REFERENCES currencies(code);
ALTER TABLE term_deposit_certificates ADD COLUMN real_positive_minor INTEGER;
ALTER TABLE term_deposit_certificates ADD COLUMN real_negative_minor INTEGER;
ALTER TABLE term_deposit_certificates ADD COLUMN adjusted_positive_minor INTEGER;
ALTER TABLE term_deposit_certificates ADD COLUMN adjusted_negative_minor INTEGER;
-- Rows of something other than a term deposit. The totals count them and the periods do not.
ALTER TABLE term_deposit_certificates ADD COLUMN other_rows INTEGER;

-- What a savings account's yearly credit is. The bank pays the inflation adjustment of the balance and
-- the interest above it, and only the interest is income (DJ 1890). A row here marks its movement.
CREATE TABLE movement_interest_parts (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  part TEXT NOT NULL CHECK (part IN ('interest', 'inflation_adjustment'))
);
