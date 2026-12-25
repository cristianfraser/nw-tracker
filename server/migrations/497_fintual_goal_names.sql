-- The other names one Fintual goal is printed under (fintualNamedGoals.ts). A mail names a goal only by
-- name, and Fintual's mails, its goals read and the app's account need not print the same one.
-- `name_key` is the name folded as names are compared. A row comes from a source that prints the name
-- beside the goal's id (`certificado`, `goals_read`) or from the person who said whose name it is
-- (`person`), never from two names looking alike. A person's NULL goal says the name is of a goal
-- of its own. One name on two goals is allowed on file and refused where it is read.
CREATE TABLE fintual_goal_names (
  id INTEGER PRIMARY KEY,
  name_key TEXT NOT NULL CHECK (name_key <> ''),
  goal_id TEXT CHECK (goal_id <> ''),
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('certificado', 'goals_read', 'person')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (goal_id IS NOT NULL OR source = 'person')
);
CREATE UNIQUE INDEX fintual_goal_names_key_goal ON fintual_goal_names (name_key, COALESCE(goal_id, ''));
