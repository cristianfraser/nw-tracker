-- Billing months of a card, per currency, with no statement between two that are on file (`cards/cardStatementGaps.ts`):
-- the card's twin of `bank_history_gaps`. `next_month`: the
-- billing month of the statement after the gap; `known_from`: the first day what the card owes is known again.
CREATE TABLE card_statement_gaps (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  from_day TEXT NOT NULL,
  to_day TEXT NOT NULL,
  first_missing_month TEXT NOT NULL,
  last_missing_month TEXT NOT NULL,
  next_month TEXT NOT NULL,
  known_from TEXT NOT NULL,
  PRIMARY KEY (account_id, currency, from_day)
);

-- Accounts that other documents show moving money before the first day any of their own answers for
-- (`accountEarlyHistory.ts`). The hook (`migrationHooks/statementGaps597.ts`) installs both tables' change triggers.
CREATE TABLE account_early_history (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  before_day TEXT NOT NULL,
  first_evidence_day TEXT NOT NULL
);
