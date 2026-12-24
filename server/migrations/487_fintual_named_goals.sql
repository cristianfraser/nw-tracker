-- A Fintual goal known only by the name a mail printed (fintualNamedGoals.ts): its fund account,
-- created under `import:fintual|goal-name=<name key>` to hold the money the mail states. The mail
-- names no goal id, fund or cuotas held, so the account's earlier history is missing. When
-- Fintual's signed-in read lists the one goal of that name, the account takes that goal's key
-- (`import:fintual|goal=<goal id>`) and this row stays: it says the account's ledger began with a
-- mail, so cuotas out before any cuotas in are a missing start, not a broken ledger.
CREATE TABLE fintual_named_goals (
  name_key TEXT PRIMARY KEY CHECK (name_key <> ''),
  account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
