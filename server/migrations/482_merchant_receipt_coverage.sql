-- A merchant receipt no card statement on file can bill: its card is not on file, or the receipt
-- predates everything its card's statements hold. Terminal while it stands, and no longer
-- «waiting for its charge»; settled again after every merchant document and every card statement
-- import, so a statement imported later reopens the receipt (merchantReceiptCoverage.ts).
CREATE TABLE merchant_receipt_coverage (
  receipt_id INTEGER PRIMARY KEY REFERENCES merchant_receipts(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('no_statement_covers')),
  reason TEXT NOT NULL CHECK (reason IN ('card_not_on_file', 'before_first_statement')),
  -- The first day the card's statements on file reach back to; NULL when the card is not on file.
  covered_from TEXT,
  settled_at TEXT NOT NULL,
  CHECK ((reason = 'before_first_statement') = (covered_from IS NOT NULL))
);
