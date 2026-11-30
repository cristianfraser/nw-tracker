-- A notification that reports a condition which can end (a failing run, a source that keeps failing,
-- a document not received, a balance that differs) names it in `condition_key` (e.g.
-- `ingest:nightly`, `sync:<source>`; the builders live beside each title) and stays open until the
-- code path that sees the condition end sets `resolved_at` on that key's open notifications
-- (`resolveAppMessages`, `appMessages.ts`). One-shot findings carry no key. `resolved_at` is UTC in
-- `datetime('now')` format, like `created_at`. Machine bookkeeping: no write-log triggers.
ALTER TABLE app_messages ADD COLUMN condition_key TEXT;
ALTER TABLE app_messages ADD COLUMN resolved_at TEXT;
CREATE INDEX IF NOT EXISTS idx_app_messages_open_condition ON app_messages (condition_key)
  WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key IS NOT NULL
