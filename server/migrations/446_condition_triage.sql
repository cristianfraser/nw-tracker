-- Condition triage (docs/condition-triage-plan.md). Every table here is machine bookkeeping read by
-- no cached payload, so each is in UNLOGGED_TABLES (markInputTriggers.ts). Applying a fix writes
-- movements, which the change log records as usual.

-- A brokers movement list compared with the ledger (plan 2.2): one row per applied list. The list
-- as sent is kept 90 days (list_json set to null by the daily prune), the problems stay.
CREATE TABLE broker_list_compares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  read_at TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  list_json TEXT,
  problems_json TEXT NOT NULL,
  written INTEGER NOT NULL,
  clean INTEGER NOT NULL CHECK (clean IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX broker_list_compares_broker ON broker_list_compares (broker, id);

-- What an investigation found about one episode of an open condition (plan 3.2).
CREATE TABLE condition_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_key TEXT NOT NULL,
  episode_message_id INTEGER NOT NULL REFERENCES app_messages(id) ON DELETE CASCADE,
  basis_message_id INTEGER NOT NULL REFERENCES app_messages(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('data_fix', 'code_bug', 'transient', 'unknown')),
  confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  questions_json TEXT NOT NULL DEFAULT '[]',
  missing_evidence TEXT,
  expect_by TEXT,
  answers_seen_json TEXT NOT NULL DEFAULT '[]',
  model TEXT NOT NULL,
  disclosure TEXT NOT NULL CHECK (disclosure IN ('none', 'synthetic', 'real')),
  reproduced INTEGER CHECK (reproduced IN (0, 1)),
  reproduction_json TEXT,
  snapshot_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  applied_option TEXT CHECK (applied_option IN ('a', 'b', 'c')),
  applied_at TEXT,
  applied_by TEXT CHECK (applied_by IN ('user', 'auto')),
  applied_result_json TEXT,
  confirmed_at TEXT,
  unconfirmed_at TEXT,
  undone_at TEXT,
  dismissed_at TEXT,
  disclosure_choice TEXT CHECK (disclosure_choice IN ('local', 'real')),
  disclosure_chosen_at TEXT
);
CREATE INDEX condition_findings_key ON condition_findings (condition_key, id);
CREATE INDEX condition_findings_episode ON condition_findings (episode_message_id, id);

-- What the user told the investigator: an answer to a question, or a note of their own (question_id
-- null). Read by every later investigation of the key, kept a year.
CREATE TABLE condition_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_key TEXT NOT NULL,
  finding_id INTEGER REFERENCES condition_findings(id) ON DELETE SET NULL,
  question_id TEXT,
  answer TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX condition_answers_key ON condition_answers (condition_key, id);

-- The movements a fix wrote: the only rows an Undo may delete. A movement the fix wrote goes with
-- its row here when deleted any other way (a fold, a restate).
CREATE TABLE condition_fix_movements (
  finding_id INTEGER NOT NULL REFERENCES condition_findings(id) ON DELETE CASCADE,
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  written_json TEXT NOT NULL,
  PRIMARY KEY (finding_id, movement_id)
);

-- Per kind of fix: asks, or applies on its own once earned and switched on (plan 4.4).
-- max_amount_minor is per action in the actions currency coins, max_shares per action, a null
-- cap means never automatic.
CREATE TABLE triage_fix_patterns (
  pattern TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'ask' CHECK (mode IN ('ask', 'auto')),
  confirmed_in_a_row INTEGER NOT NULL DEFAULT 0,
  max_amount_minor INTEGER,
  max_shares REAL,
  promoted_at TEXT,
  demoted_at TEXT,
  demoted_reason TEXT
);
INSERT INTO triage_fix_patterns (pattern, mode, confirmed_in_a_row, max_amount_minor, max_shares)
VALUES ('broker.listed_missing', 'ask', 0, 20000, 1);

-- Each time a job took a condition up and ended without a finding (plan 1.5: at most 3 per episode).
CREATE TABLE condition_triage_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_key TEXT NOT NULL,
  episode_message_id INTEGER NOT NULL REFERENCES app_messages(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('no_answer', 'not_reached', 'yielded', 'skipped', 'failed')),
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX condition_triage_attempts_key ON condition_triage_attempts (condition_key, episode_message_id);

-- A prepared fixs review (plan 4.6, 4.7): code fixes and data-fix previews. The captures and dumps
-- stay in server/data/condition-triage/reviews/<finding id>/, named in files_json.
CREATE TABLE condition_fix_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES condition_findings(id) ON DELETE CASCADE,
  option_id TEXT NOT NULL CHECK (option_id IN ('a', 'b', 'c')),
  kind TEXT NOT NULL CHECK (kind IN ('code', 'data')),
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed')),
  branch TEXT,
  explanation_json TEXT,
  predicted_json TEXT,
  measured_json TEXT,
  judge_json TEXT,
  files_json TEXT NOT NULL DEFAULT '[]',
  diff_text TEXT,
  error TEXT,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (finding_id, option_id)
);

ALTER TABLE app_messages ADD COLUMN resolved_by TEXT CHECK (resolved_by IN ('check', 'hand'))
