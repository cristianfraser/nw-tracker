-- What Fintual's signed-in read stated about a goal the app does not track yet
-- (fintualGoalDiscovery.ts): the valor cuota of its one fund on a closure day. The sync holds it
-- to the official prices of that day, which Fintual publishes a day later, to prove which public
-- serie the goal holds before declaring it. One row per goal, gone once the goal is declared.
CREATE TABLE fintual_goal_sightings (
  goal_id TEXT PRIMARY KEY CHECK (goal_id <> ''),
  closure_ymd TEXT NOT NULL CHECK (closure_ymd GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  unit_value REAL NOT NULL CHECK (unit_value > 0),
  valuation_clp INTEGER NOT NULL CHECK (valuation_clp > 0)
);
