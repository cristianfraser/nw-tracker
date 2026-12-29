-- A refund may pay back several purchases, each with the part a person said (`refundPlacement.ts`). NULL = not said:
-- the app deals what is left of the refund when it reads. The links on file named one purchase and no part.
-- The table keeps its name, which the flow delete triggers of other tables read, so it is dropped and made again
-- instead of renamed. The hook (`migrationHooks/refundPurchases615.ts`) installs its write log.
CREATE TABLE card_refund_links_before_615 AS SELECT flow_id, purchase_flow_id, created_at FROM card_refund_links;
DROP TABLE card_refund_links;
CREATE TABLE card_refund_links (
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  purchase_flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  amount_minor INTEGER CHECK (amount_minor IS NULL OR (typeof(amount_minor) = 'integer' AND amount_minor > 0)),
  -- The refund's own currency.
  currency TEXT REFERENCES currencies(code),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (flow_id, purchase_flow_id),
  CHECK (flow_id <> purchase_flow_id),
  CHECK ((amount_minor IS NULL) = (currency IS NULL))
);
INSERT INTO card_refund_links (flow_id, purchase_flow_id, created_at)
  SELECT flow_id, purchase_flow_id, created_at FROM card_refund_links_before_615;
DROP TABLE card_refund_links_before_615;
CREATE INDEX idx_card_refund_links_purchase ON card_refund_links(purchase_flow_id);
