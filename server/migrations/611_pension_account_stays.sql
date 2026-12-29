-- The fund managers one pension account was at, when its certificates state the member's whole life: one row per stay,
-- the last one its present manager's. The account is priced by a series of its own, each stay by its manager's official
-- value (`pensionAccountStays.ts`). The hook adds the `pension_manager_change` kind to the flow trigger's kind map.
CREATE TABLE pension_account_stays (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  afp TEXT NOT NULL CHECK (afp <> ''),
  fund TEXT NOT NULL CHECK (fund <> ''),
  -- The first day the account takes this manager's price: that of its first row, then those of the arrivals.
  from_day TEXT NOT NULL CHECK (from_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- What the manager received, NULL on the first stay; and what left it and when, NULL on the last one.
  arrived_cuotas REAL CHECK (arrived_cuotas > 0),
  sold_on TEXT CHECK (sold_on >= from_day),
  sold_cuotas REAL CHECK (sold_cuotas > 0),
  -- The row that swaps the units of the manager before for this one's.
  movement_id INTEGER UNIQUE REFERENCES movements(id) ON DELETE SET NULL,
  PRIMARY KEY (account_id, seq),
  CHECK ((seq = 0) = (arrived_cuotas IS NULL)),
  CHECK ((sold_on IS NULL) = (sold_cuotas IS NULL))
);
