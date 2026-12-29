-- The executed trades a broker lists itself, each with its ticker (`brokerListedTrades.ts`): evidence of what a trade mail's
-- company name is, never a movement. `broker_list_compares` keeps a list only when it was compared, and for some months.
CREATE TABLE broker_listed_trades (
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  list_id TEXT NOT NULL CHECK (list_id <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('buy', 'sell')),
  symbol TEXT NOT NULL CHECK (symbol <> ''),
  traded_on TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  -- The fill's shares as listed: a decimal string.
  units TEXT NOT NULL,
  read_at TEXT NOT NULL,
  -- The mail this trade is, and the name it prints (`brokerInstrumentNameKey`): the last send of the mails that held it says.
  message_id TEXT,
  name_key TEXT,
  -- 1 once a trade of the name was booked with nothing but this list to say its ticker (as `broker_dividend_names`).
  booked_alone INTEGER NOT NULL DEFAULT 0 CHECK (booked_alone IN (0, 1)),
  PRIMARY KEY (broker, list_id),
  CHECK ((message_id IS NULL) = (name_key IS NULL))
);
CREATE INDEX broker_listed_trades_figures ON broker_listed_trades (broker, kind, traded_on, amount_minor);
CREATE INDEX broker_listed_trades_name ON broker_listed_trades (broker, name_key);
-- The last read of each broker's list, also one that listed no trade: a mail older than it was looked for there.
CREATE TABLE broker_listed_trade_reads (
  broker TEXT PRIMARY KEY CHECK (broker IN ('fintual', 'racional')),
  read_at TEXT NOT NULL
);
