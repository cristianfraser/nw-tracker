-- Which ticker a company name in a broker's mail is (brokerFundNames.ts), for a trade that states none.
-- `public_lookup`: settled from a public listing that prints the same name and traded at the mail's price
-- that day, with what proved it. `person`: said in the app, once. New installations start with none.
CREATE TABLE broker_fund_names (
  id INTEGER PRIMARY KEY,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  -- The name as names are compared at one broker (`brokerInstrumentNameKey`).
  name_key TEXT NOT NULL CHECK (name_key <> ''),
  name TEXT NOT NULL,
  symbol TEXT NOT NULL CHECK (symbol <> ''),
  currency TEXT NOT NULL REFERENCES currencies(code),
  origin TEXT NOT NULL CHECK (origin IN ('public_lookup', 'person')),
  listing_name TEXT,
  listing_exchange TEXT,
  trade_day TEXT CHECK (trade_day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  fill_price REAL,
  day_low REAL,
  day_high REAL,
  -- The other symbols the broker printed beside the name when the person answered: they contradict nothing any more.
  settled_against TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (broker, name_key),
  CHECK (origin = 'person' OR (listing_name IS NOT NULL AND listing_exchange IS NOT NULL AND trade_day IS NOT NULL
    AND fill_price IS NOT NULL AND day_low IS NOT NULL AND day_high IS NOT NULL))
);

-- A name waiting for the person: the last lookup's answer and why it settled nothing.
CREATE TABLE broker_fund_name_questions (
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  name_key TEXT NOT NULL CHECK (name_key <> ''),
  name TEXT NOT NULL,
  currency TEXT NOT NULL REFERENCES currencies(code),
  reason TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  trades_json TEXT NOT NULL,
  looked_up_at TEXT NOT NULL,
  PRIMARY KEY (broker, name_key)
);

-- The trades on file by a name's ticker: while one stands on it, the ticker cannot be changed under it.
CREATE TABLE broker_fund_name_trades (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  fund_name_id INTEGER NOT NULL REFERENCES broker_fund_names(id) ON DELETE CASCADE
);
CREATE INDEX broker_fund_name_trades_name ON broker_fund_name_trades (fund_name_id);
