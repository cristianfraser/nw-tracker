-- Which card a bank's contract number is of (cards/documentAccount.ts). Santander names a card in its
-- site's feeds by its contract number, never by its plastic, and states the two together in its product
-- summary and in each statement's header: a row is written the first time an import reads both. It
-- replaces a map kept by hand in a file. The account is stored and not the plastic, because a replaced
-- plastic keeps its contract. The plastic is the one the row was learned from.
CREATE TABLE card_contracts (
  issuer TEXT NOT NULL,
  contract_number TEXT NOT NULL CHECK (contract_number <> '' AND contract_number NOT GLOB '*[^0-9]*'),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_last4 TEXT NOT NULL CHECK (card_last4 GLOB '[0-9][0-9][0-9][0-9]'),
  learned_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (issuer, contract_number)
);
-- An installation that already recorded the bank's credit lines has read both numbers together, on the
-- card each belongs to: it starts with those contracts. The other issuer's `bank_account` is a plastic.
INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4)
SELECT c.issuer, s.bank_account, s.account_id, s.plastic_last4
FROM cc_bank_cupo_snapshots s
JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
WHERE s.id IN (
  SELECT MAX(s2.id)
  FROM cc_bank_cupo_snapshots s2 JOIN cc_bank_cupo_captures c2 ON c2.id = s2.capture_id
  WHERE c2.issuer = 'santander'
  GROUP BY s2.bank_account
);
