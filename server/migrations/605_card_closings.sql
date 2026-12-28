-- What ends the debt of a card whose statements stopped while it owed (`cards/cardClosings.ts`).
-- A person's word that the card was closed: it owes nothing from that day on, unless a later document of the card or payment to it
-- says otherwise. `contradicted_on` is the day of that one, derived.
CREATE TABLE card_closed_marks (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  closed_on TEXT NOT NULL CHECK (closed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  contradicted_on TEXT CHECK (contradicted_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')
);

-- Derived from the payments on file, never edited (`cards/cardPaidInFull.ts`): the one transfer to the card after its last
-- statement that equals all it owed in that currency, by its day.
CREATE TABLE card_paid_in_full (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  PRIMARY KEY (account_id, currency)
);

-- The hook (`migrationHooks/cardClosings605.ts`) installs the tables' change triggers.
