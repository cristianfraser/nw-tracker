-- The ticker a broker's dividend mails print beside a company's name (`brokerInstruments.ts`): evidence, one row per pair, so a
-- name printed beside two tickers keeps both and settles nothing. What a name means stays in `broker_fund_names`.
CREATE TABLE broker_dividend_names (
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  -- The name as names are compared at one broker (`brokerInstrumentNameKey`).
  name_key TEXT NOT NULL CHECK (name_key <> ''),
  symbol TEXT NOT NULL CHECK (symbol <> ''),
  PRIMARY KEY (broker, name_key, symbol)
);
