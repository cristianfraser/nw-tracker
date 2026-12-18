-- Staged grocery receipt documents that are stuck (store.receipt_backlog, storeReceiptBacklog.ts):
-- one row per document whose condition `grocery-receipt:<root>/<dir>` was notified, with the finding
-- it was notified for, so a condition resolved by hand comes back only when the finding changes.
-- The row goes once the document is no longer stuck. Bookkeeping read by no cached payload
-- (UNLOGGED_TABLES).
CREATE TABLE store_receipt_backlog_findings (
  document TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('failed', 'waiting')),
  finding TEXT NOT NULL,
  notified_at TEXT NOT NULL DEFAULT (datetime('now'))
);
