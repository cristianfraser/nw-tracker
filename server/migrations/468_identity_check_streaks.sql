-- The last verdict of each identity check (`series-identity:<unit>`, `pl-identity:<unit>`,
-- differenceStreak.ts `settleStoredStreak`): what differed and how many warms or days in a row, kept
-- across restarts so a deploy neither starts the count again nor notifies a standing difference
-- twice. Unlogged (markInputTriggers.ts UNLOGGED_TABLES): only the checks read it.
CREATE TABLE identity_check_streaks (
  condition_key TEXT PRIMARY KEY,
  -- Every differing figure, to the coin; empty when the last check agreed.
  signature TEXT NOT NULL,
  streak INTEGER NOT NULL CHECK (streak >= 0),
  -- The Chile day the streak last counted, for a check that counts days; null for one that counts warms.
  counted_on TEXT
);
