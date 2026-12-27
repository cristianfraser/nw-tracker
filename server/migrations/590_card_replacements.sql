-- Two card accounts of which the newer may have replaced the older, while no printed proof says so
-- (`cards/cardReplacements.ts`). `open`: what the older one owes after its last bill is not known. `two_cards`: a person
-- said they are two cards. The hook (`migrationHooks/cardReplacements590.ts`) installs the table's change triggers.
CREATE TABLE card_replacements (
  older_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  newer_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  newer_last4 TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'two_cards')),
  PRIMARY KEY (older_account_id, newer_account_id)
);
