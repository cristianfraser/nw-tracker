-- The home dashboard's world clocks (docs/history/dashboard-mobile-redesign-plan.md phase 4): the person's
-- own list, in order, each a city label in a time zone, optionally tied to a market whose session
-- state dims the clock while it is closed. The owner is seeded with Santiago and New York; the
-- demo person's generator adds Seoul. Display preference, never an input of any mark: unlogged.

CREATE TABLE dashboard_clocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position INTEGER NOT NULL CHECK (position >= 0),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 60),
  time_zone TEXT NOT NULL CHECK (length(trim(time_zone)) > 0),
  market_id TEXT REFERENCES markets (id),
  shown INTEGER NOT NULL DEFAULT 1 CHECK (shown IN (0, 1))
);

INSERT INTO dashboard_clocks (position, label, time_zone, market_id, shown) VALUES (0, 'Santiago', 'America/Santiago', 'santiago', 1);
INSERT INTO dashboard_clocks (position, label, time_zone, market_id, shown) VALUES (1, 'New York', 'America/New_York', 'nyse', 1);
