-- What the receipt backlog says about a stuck document, as structured columns (store.receipt_backlog,
-- storeReceiptBacklog.ts): the failure code of a document the parser could not read, and for a
-- parsed one waiting for its card line the purchase time, the chain, the pesos its payment leg
-- carries and which leg it is. The triage worker has no staged files; it reads these. NULL: not
-- told (a feeder from before they existed, a failure recorded before the code, a document not
-- parsed yet). `paid_amount_minor` counts the coins of `paid_currency` (pesos: whole pesos).
ALTER TABLE store_receipt_backlog_findings ADD COLUMN failure_code TEXT
  CHECK (failure_code IS NULL OR failure_code IN ('impossible_date', 'no_total', 'no_items', 'unknown_layout', 'text_missing', 'other'));
ALTER TABLE store_receipt_backlog_findings ADD COLUMN purchased_at TEXT;
ALTER TABLE store_receipt_backlog_findings ADD COLUMN chain TEXT;
ALTER TABLE store_receipt_backlog_findings ADD COLUMN paid_amount_minor INTEGER;
ALTER TABLE store_receipt_backlog_findings ADD COLUMN paid_currency TEXT REFERENCES currencies(code);
ALTER TABLE store_receipt_backlog_findings ADD COLUMN paid_with TEXT
  CHECK (paid_with IS NULL OR paid_with IN ('card', 'other_card', 'cash', 'unknown'));
