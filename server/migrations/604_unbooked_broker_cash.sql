-- Money a broker's documents say entered or left its cash and that no movement holds yet (`brokerUnbookedCash.ts`): the rows
-- of a mail or of a list read that wait for a ticker, an account or a person. `amount_minor` NULL: the document states none.
CREATE TABLE broker_unbooked_cash (
  id INTEGER PRIMARY KEY,
  broker TEXT NOT NULL,
  document_key TEXT NOT NULL,
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  currency TEXT NOT NULL REFERENCES currencies(code),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR (typeof(amount_minor) = 'integer' AND amount_minor > 0))
);
CREATE INDEX idx_broker_unbooked_cash_document ON broker_unbooked_cash(broker, document_key);

-- The last write order (`flow_first_seen.first_seen_seq`) before the listing that dropped an annulled purchase: a charge first
-- seen above it was not listed beside the purchase (`cards/renamedRelistings.ts`). NULL: not dropped by a listing.
ALTER TABLE cc_annulled_purchases ADD COLUMN dropped_after_seq INTEGER;
UPDATE cc_annulled_purchases
SET dropped_after_seq = (SELECT COALESCE(MAX(f.first_seen_seq), 0) FROM flow_first_seen f WHERE datetime(f.first_seen_at) <= cc_annulled_purchases.created_at)
WHERE basis IN ('feed_drop', 'cupo_gap');
-- The hook (`migrationHooks/unbookedBrokerCash604.ts`) installs the new table's write triggers and the column's.
