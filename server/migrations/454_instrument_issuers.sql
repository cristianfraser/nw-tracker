-- The issuer's domicilio and ciudad of an instrument: what the DJ 1929's dividend rows (operación
-- 10, docs/dj1929-plan.md) print for the foreign issuer. Set by hand per ticker
-- (`npm run instrument:set-issuer`; `instrumentIssuers.ts`), never derived. The write-log
-- triggers are added by the migration's hook (`instrumentIssuers454.ts`).

CREATE TABLE instrument_issuers (
  ticker TEXT PRIMARY KEY REFERENCES market_symbols(ticker),
  domicile TEXT NOT NULL CHECK (domicile <> '' AND trim(domicile) = domicile),
  city TEXT NOT NULL CHECK (city <> '' AND trim(city) = city),
  recorded_at TEXT NOT NULL
)
