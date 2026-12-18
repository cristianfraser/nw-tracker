-- What the server answered for a stuck waiting receipt the run it was last sent
-- (store.receipt_backlog `last_outcome`, storeReceiptBacklog.ts), as a closed status: the card-line
-- outcome of `store.receipt` (`awaiting_card_line`, `pending_branch`, …). The triage rules read it
-- (conditionTriage/families/groceryReceipt.ts), never the finding text. NULL: not sent this run, or
-- refused (the refusal is the finding's text, for people).
ALTER TABLE store_receipt_backlog_findings ADD COLUMN last_movement_status TEXT
  CHECK (last_movement_status IS NULL OR last_movement_status IN (
    'created', 'duplicate', 'same_day_amount', 'closed_month', 'not_card_paid', 'chain_items_only', 'not_attempted',
    'awaiting_card_line', 'no_card_line', 'ambiguous_card_line', 'pending_branch', 'matched'));
