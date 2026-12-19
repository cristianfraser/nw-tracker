-- Dated reminders (`reminders.ts`): on its day a reminder raises a «Needs attention» notification
-- (`reminder:<id>`), open until resolved. A reminder may carry a coded check (`check_kind` +
-- `check_param`, `reminderChecks.ts`) whose state the notification states; with `resolve` =
-- `when_clear` it is not raised when the check is already clear on its day, and is resolved once it
-- clears. `outcome` says what its day did: `raised`, or `skipped_clear`. `check_state` is the check's
-- state as last notified (its structured signature, never the text): an open reminder whose check
-- moves is notified again under its key, so the triage looks again. Machine bookkeeping for no
-- payload: unlogged.

CREATE TABLE reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  due_on TEXT NOT NULL CHECK (due_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  body TEXT NOT NULL CHECK (length(body) <= 2000),
  check_kind TEXT CHECK (check_kind IS NULL OR check_kind IN ('dj1929')),
  check_param TEXT,
  resolve TEXT NOT NULL DEFAULT 'by_hand' CHECK (resolve IN ('by_hand', 'when_clear')),
  created_at TEXT NOT NULL,
  raised_at TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('raised', 'skipped_clear')),
  check_state TEXT,
  CHECK ((check_kind IS NULL) = (check_param IS NULL)),
  CHECK (resolve = 'by_hand' OR check_kind IS NOT NULL),
  CHECK ((raised_at IS NULL) = (outcome IS NULL))
)
