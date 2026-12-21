-- Every asset a broker offers, as its own search lists them (`broker.catalog`, brokerCatalog.ts):
-- the broker's name → symbol pairs a notification resolves by when the account does not hold the
-- line (brokerSymbolForFundName). A row is kept when a later read no longer lists it: a name stays
-- evidence of its symbol. `name_key` is the comparison key the lookup reads
-- (`brokerInstrumentNameKey`). Unlogged (markInputTriggers.ts UNLOGGED_TABLES): only an ingest
-- apply reads it, inside its own transaction; a monthly read of fifteen thousand rows must drop
-- no cache.
CREATE TABLE broker_catalog_assets (
  broker TEXT NOT NULL CHECK (broker IN ('fintual')),
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  broker_asset_id TEXT NOT NULL,
  buyable INTEGER NOT NULL CHECK (buyable IN (0, 1)),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (broker, symbol)
);
CREATE INDEX broker_catalog_assets_name_key ON broker_catalog_assets (broker, name_key);
