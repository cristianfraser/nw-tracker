-- The DJ 1929's interest rows (operación 11, «Intereses», docs/dj1929-plan.md question 3): the
-- payer of the interest on a deposit abroad (a broker's swept dollars, a foreign bank) as a fact,
-- and the brokers' files may now carry interest rows, whose tax id the SII asks only «que
-- tuviera» and whose address it does not ask. `broker_dj1929_rows` is rebuilt for the new CHECK
-- (nothing references it); the write-log triggers of both tables are added by the migration's hook
-- (`dj1929Interest456.ts`).

CREATE TABLE dj1929_interest_payers (
  payer_key TEXT PRIMARY KEY CHECK (payer_key LIKE 'broker:_%' OR payer_key LIKE 'bank:_%'),
  name TEXT NOT NULL CHECK (name <> '' AND trim(name) = name),
  tax_id TEXT CHECK (tax_id IS NULL OR (tax_id <> '' AND trim(tax_id) = tax_id)),
  country TEXT NOT NULL CHECK (length(country) = 2 AND upper(country) = country),
  recorded_at TEXT NOT NULL
);

CREATE TABLE broker_dj1929_rows_new (
  file_id INTEGER NOT NULL REFERENCES broker_dj1929_files(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  operation INTEGER NOT NULL CHECK (operation IN (10, 11, 13)),
  name TEXT NOT NULL CHECK (name <> ''),
  tax_id TEXT CHECK (tax_id IS NULL OR tax_id <> ''),
  country TEXT NOT NULL CHECK (length(country) = 2),
  domicile TEXT,
  city TEXT,
  currency TEXT NOT NULL REFERENCES currencies(code),
  value_dec31_minor INTEGER CHECK (value_dec31_minor >= 0),
  gains_minor INTEGER CHECK (gains_minor >= 0),
  losses_minor INTEGER CHECK (losses_minor >= 0),
  dividends_minor INTEGER CHECK (dividends_minor >= 0),
  tax_paid_minor INTEGER CHECK (tax_paid_minor >= 0),
  interest_minor INTEGER CHECK (interest_minor >= 0),
  PRIMARY KEY (file_id, ordinal),
  CHECK (
    (operation = 13 AND tax_id IS NOT NULL AND value_dec31_minor IS NOT NULL AND gains_minor IS NOT NULL AND losses_minor IS NOT NULL
      AND domicile IS NULL AND city IS NULL AND dividends_minor IS NULL AND tax_paid_minor IS NULL AND interest_minor IS NULL)
    OR (operation = 10 AND tax_id IS NOT NULL AND dividends_minor IS NOT NULL AND tax_paid_minor IS NOT NULL AND domicile IS NOT NULL AND city IS NOT NULL
      AND value_dec31_minor IS NULL AND gains_minor IS NULL AND losses_minor IS NULL AND interest_minor IS NULL)
    OR (operation = 11 AND interest_minor IS NOT NULL
      AND value_dec31_minor IS NULL AND gains_minor IS NULL AND losses_minor IS NULL AND dividends_minor IS NULL)
  )
);

INSERT INTO broker_dj1929_rows_new (file_id, ordinal, operation, name, tax_id, country, domicile, city, currency, value_dec31_minor, gains_minor, losses_minor, dividends_minor, tax_paid_minor)
SELECT file_id, ordinal, operation, name, tax_id, country, domicile, city, currency, value_dec31_minor, gains_minor, losses_minor, dividends_minor, tax_paid_minor
FROM broker_dj1929_rows;

DROP TABLE broker_dj1929_rows;

ALTER TABLE broker_dj1929_rows_new RENAME TO broker_dj1929_rows
