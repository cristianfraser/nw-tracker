-- A condition has one open notification: its key is its identity. One raised again while it is open is the
-- same row, unread again, with its newest text (appMessages.ts); these say how often and since when.
-- created_at is when it was last raised.
ALTER TABLE app_messages ADD COLUMN raised_count INTEGER NOT NULL DEFAULT 1 CHECK (raised_count >= 1);
ALTER TABLE app_messages ADD COLUMN first_raised_at TEXT;

-- The keys that have several open rows: the oldest is the episode findings and attempts belong to, so it
-- stays, with the newest one's text and job, and unread when any was. The others are kept as log lines.
CREATE TEMP TABLE open_conditions_584 AS
  SELECT condition_key, MIN(id) AS kept, MAX(id) AS newest, COUNT(*) AS n, MIN(created_at) AS since, SUM(read_at IS NULL) AS unread
  FROM app_messages
  WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key IS NOT NULL
  GROUP BY condition_key HAVING COUNT(*) > 1;

CREATE TEMP TABLE open_condition_rows_584 AS
  SELECT m.id, m.title, m.body, m.created_at, m.job_id, m.read_at, o.kept, o.newest, o.n, o.since, o.unread
  FROM app_messages m JOIN open_conditions_584 o ON o.condition_key = m.condition_key
  WHERE m.kind = 'notification' AND m.resolved_at IS NULL;

UPDATE condition_findings SET basis_message_id = (SELECT r.kept FROM open_condition_rows_584 r WHERE r.id = basis_message_id)
  WHERE basis_message_id IN (SELECT id FROM open_condition_rows_584);

-- The kept row and the newest one swap what they say: the newest's id then holds the oldest text.
UPDATE app_messages SET
    title = (SELECT n.title FROM open_condition_rows_584 r JOIN open_condition_rows_584 n ON n.id = CASE WHEN r.id = r.kept THEN r.newest ELSE r.kept END WHERE r.id = app_messages.id),
    body = (SELECT n.body FROM open_condition_rows_584 r JOIN open_condition_rows_584 n ON n.id = CASE WHEN r.id = r.kept THEN r.newest ELSE r.kept END WHERE r.id = app_messages.id),
    job_id = (SELECT n.job_id FROM open_condition_rows_584 r JOIN open_condition_rows_584 n ON n.id = CASE WHEN r.id = r.kept THEN r.newest ELSE r.kept END WHERE r.id = app_messages.id),
    created_at = (SELECT n.created_at FROM open_condition_rows_584 r JOIN open_condition_rows_584 n ON n.id = CASE WHEN r.id = r.kept THEN r.newest ELSE r.kept END WHERE r.id = app_messages.id)
  WHERE id IN (SELECT kept FROM open_conditions_584 UNION SELECT newest FROM open_conditions_584);

UPDATE app_messages SET
    raised_count = (SELECT o.n FROM open_conditions_584 o WHERE o.kept = app_messages.id),
    first_raised_at = (SELECT o.since FROM open_conditions_584 o WHERE o.kept = app_messages.id),
    read_at = CASE WHEN (SELECT o.unread FROM open_conditions_584 o WHERE o.kept = app_messages.id) > 0 THEN NULL ELSE read_at END
  WHERE id IN (SELECT kept FROM open_conditions_584);

UPDATE app_messages SET kind = 'log', condition_key = NULL, read_at = NULL
  WHERE id IN (SELECT id FROM open_condition_rows_584 WHERE id <> kept);

DROP TABLE open_condition_rows_584;
DROP TABLE open_conditions_584;

DROP INDEX idx_app_messages_open_condition;
CREATE UNIQUE INDEX idx_app_messages_open_condition ON app_messages (condition_key)
  WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key IS NOT NULL;
