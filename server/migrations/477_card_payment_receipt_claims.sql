-- Which movement each card payment receipt stands for (santanderCcPaymentReceipts.ts): the debit or
-- transfer it re-dated or recognised, or the transfer it wrote. One receipt, one movement: a claimed
-- movement is never a candidate for another receipt. Keyed by the movement's flow, which survives the
-- debit becoming a transfer (the mirror converter folds its flow into the transfer's). Machine
-- bookkeeping no cached payload reads, so it is not logged.
CREATE TABLE card_payment_receipt_claims (
  message_id TEXT PRIMARY KEY,
  flow_id INTEGER NOT NULL UNIQUE REFERENCES flows(id) ON DELETE CASCADE,
  claimed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The payments written from a receipt before this table: their mail is on their own record. What a
-- receipt re-dated or recognised before is not recorded anywhere that survives (an answer on file
-- names a movement id, and ids are reused), so those stay unclaimed.
INSERT INTO card_payment_receipt_claims (message_id, flow_id)
  SELECT s.message_id, m.flow_id FROM santander_synthetic_cc_payment_transfers s JOIN movements m ON m.id = s.movement_id
