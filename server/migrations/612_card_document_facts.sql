-- The plastics of additional cardholders the documents themselves showed (`ccAdditionalCardLine.ts`): a purchase the bank's
-- listing marks as an additional card's, billed by a statement line of that plastic. Derived, never edited: a plastic a person
-- declares stays in `cc-cards.json`.
CREATE TABLE additional_card_plastics (
  last4 TEXT PRIMARY KEY CHECK (last4 GLOB '[0-9][0-9][0-9][0-9]')
);

-- When a card's listings were read, per currency and Chile day (`cards/olderListing.ts`): a listing that arrives after a newer
-- one only adds what it alone knows. `last_complete_at` is the day's last read that proved the currency's list whole, so a
-- purchase it does not show had been dropped by then; NULL when none did.
CREATE TABLE card_listing_reads (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  read_on TEXT NOT NULL CHECK (read_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  last_read_at TEXT NOT NULL,
  last_complete_at TEXT,
  PRIMARY KEY (account_id, currency, read_on)
);

-- The days on record before this table. Midnight, so that a listing of the same day is not taken for an older one.
INSERT INTO card_listing_reads (account_id, currency, read_on, last_read_at)
SELECT s.account_id, l.currency, g.listed_on, MIN(g.listed_on || 'T00:00:00.000Z')
FROM card_line_last_listed g JOIN cc_statement_lines l ON l.id = g.line_id JOIN cc_statements s ON s.id = l.statement_id
GROUP BY s.account_id, l.currency, g.listed_on;

-- The instant of that last listing, for the lines listed since: two listings of one day are told apart.
ALTER TABLE card_line_last_listed ADD COLUMN listed_at TEXT;

-- The last listing that showed a purchase now annulled. An older listing that arrives later may show it after that, or may be
-- the first that no longer does. No row: no listing on record says when it was last shown.
CREATE TABLE card_annulment_last_listed (
  annulled_purchase_id INTEGER PRIMARY KEY REFERENCES cc_annulled_purchases(id) ON DELETE CASCADE,
  listed_at TEXT NOT NULL
);

-- The hook (`migrationHooks/cardDocumentFacts612.ts`) installs the change triggers of the first table.
