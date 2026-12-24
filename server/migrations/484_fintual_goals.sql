-- The Fintual goals the app tracks, as rows (fintualGoals.ts): each goal's id at Fintual, the import
-- key of its fund account, its valor cuota series and the public serie its official prices come
-- from. Before, they were a constant holding one person's goals. A goal's account is found by its
-- import key; one declared from now on carries `import:fintual|goal=<goal id>`, whose trigger
-- gives it the `fintual_goal` role (the hook installs it, and moves the old constant's goals in
-- where their accounts exist).
CREATE TABLE fintual_goals (
  goal_id TEXT PRIMARY KEY CHECK (goal_id <> ''),
  import_key TEXT NOT NULL UNIQUE CHECK (import_key <> ''),
  name TEXT NOT NULL CHECK (name <> ''),
  category_slug TEXT NOT NULL CHECK (category_slug <> ''),
  apv_leaf_slug TEXT,
  name_words TEXT NOT NULL CHECK (name_words <> ''),
  series_key TEXT NOT NULL UNIQUE CHECK (series_key <> ''),
  public_serie INTEGER NOT NULL CHECK (public_serie > 0),
  fund_name TEXT NOT NULL CHECK (fund_name <> ''),
  rn_proxy INTEGER NOT NULL CHECK (rn_proxy IN (0, 1)),
  apv INTEGER NOT NULL CHECK (apv IN (0, 1)),
  display_order INTEGER NOT NULL
);
