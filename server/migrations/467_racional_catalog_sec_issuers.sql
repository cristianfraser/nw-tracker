-- docs/broker-catalogs-plan.md. (1) The broker catalog takes Racional's too, and keeps the asset
-- type and market Racional's search states (null for Fintual, which states neither). Rebuilt for
-- the CHECK; unlogged and with no foreign keys, so a plain copy.
CREATE TABLE broker_catalog_assets_new (
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  broker_asset_id TEXT NOT NULL,
  buyable INTEGER NOT NULL CHECK (buyable IN (0, 1)),
  asset_type TEXT CHECK (asset_type IN ('EQUITY', 'ETF', 'ADR', 'ETN')),
  market TEXT CHECK (market IN ('US', 'CL')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (broker, symbol)
);
INSERT INTO broker_catalog_assets_new (broker, symbol, name, name_key, broker_asset_id, buyable, first_seen_at, last_seen_at)
  SELECT broker, symbol, name, name_key, broker_asset_id, buyable, first_seen_at, last_seen_at FROM broker_catalog_assets;
DROP TABLE broker_catalog_assets;
ALTER TABLE broker_catalog_assets_new RENAME TO broker_catalog_assets;
CREATE INDEX broker_catalog_assets_name_key ON broker_catalog_assets (broker, name_key);

-- (2) What the SEC's EDGAR states (`security.issuers`, secIssuers.ts): each US-listed ticker's
-- registrant and whether it is on the fund list, and each registrant's incorporation. Facts only;
-- `issuerSitus.ts` derives the situs. Rows a later read no longer lists are kept (a delisted ticker
-- still held needs its issuer). Unlogged (markInputTriggers.ts): read by the estate-tax meter and
-- the catalog page, both built on each request and held in no cache.
CREATE TABLE sec_issuers (
  cik INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  entity_type TEXT,
  sic_description TEXT,
  incorporation_code TEXT,
  incorporation_description TEXT,
  business_location TEXT,
  foreign_forms INTEGER NOT NULL CHECK (foreign_forms IN (0, 1)),
  fetched_at TEXT NOT NULL,
  read_at TEXT NOT NULL
);
CREATE TABLE sec_tickers (
  symbol TEXT PRIMARY KEY,
  cik INTEGER NOT NULL,
  exchange TEXT,
  fund INTEGER NOT NULL CHECK (fund IN (0, 1)),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX sec_tickers_cik ON sec_tickers (cik);

-- (3) A person's correction of an issuer's situs (`npm run instrument:set-situs`), when the SEC's
-- registrant is not the security's issuer or a ticker has no SEC record (an unsponsored OTC ADR).
-- Never touched by a read; wins over the SEC facts. Keyed by the ticker as the SEC and the registry
-- spell it (share classes with a dash). Unlogged like the facts it corrects.
CREATE TABLE issuer_situs_overrides (
  ticker TEXT PRIMARY KEY,
  situs TEXT NOT NULL CHECK (situs IN ('us', 'foreign')),
  country TEXT,
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL
)
