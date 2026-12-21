-- A broker mail the feeder's classifier fits to no template (`broker.notifications`'
-- `unclassified`, brokerMailUnclassified.ts): one row per mail notified, so a mail is notified once
-- and a condition resolved by hand stays resolved. The row goes when a later send no longer lists
-- the mail (a template now reads it). Unlogged (markInputTriggers.ts UNLOGGED_TABLES): no payload
-- reads it.
CREATE TABLE broker_mail_unclassified (
  condition_key TEXT PRIMARY KEY,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  message_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  -- The mail's preview (null: none), read by the triage's rules (families/brokerMail.ts).
  snippet TEXT,
  occurred_at TEXT NOT NULL,
  notified_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (broker, message_id)
);
