-- Error tracking (runtimeErrors.ts, docs/everything-attention-plan.md §2.2): one row per error
-- signature (where + error class + normalised message, hashed), with its first and last occurrence,
-- how often it was seen, and one raw sample kept only here. An open condition `error:<hash>` is
-- notified once per signature while open and resolved once `last_seen` is 7 days old. A row never
-- notified (`notified_at` NULL) was held back by the cap of open error conditions (`error:overflow`).
-- Bookkeeping read by no cached payload (UNLOGGED_TABLES).
CREATE TABLE runtime_error_signatures (
  hash TEXT PRIMARY KEY CHECK (length(hash) = 16),
  site TEXT NOT NULL CHECK (length(site) > 0),
  error_class TEXT NOT NULL CHECK (length(error_class) > 0),
  message_norm TEXT NOT NULL,
  sample_message TEXT NOT NULL,
  sample_stack TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  notified_at TEXT
);
