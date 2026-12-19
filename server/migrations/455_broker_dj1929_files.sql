-- A broker's DJ 1929 importer file for one año tributario, stored as the broker's own reading
-- (docs/dj1929-plan.md phase 4; `broker.dj1929_file`, `brokerDj1929FileApply.ts`). A second file
-- with other bytes replaces the first. Amounts are pesos by law (the file is filed in whole pesos),
-- stored as coins of the row's `currency`. The write-log triggers are added by the migration's
-- hook (`brokerDj1929Files455.ts`).

CREATE TABLE broker_dj1929_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2017 AND 2100),
  file_name TEXT NOT NULL CHECK (file_name <> ''),
  file_sha256 TEXT NOT NULL CHECK (length(file_sha256) = 64),
  received_at TEXT NOT NULL,
  UNIQUE (broker, tax_year)
);

CREATE TABLE broker_dj1929_rows (
  file_id INTEGER NOT NULL REFERENCES broker_dj1929_files(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  operation INTEGER NOT NULL CHECK (operation IN (10, 13)),
  name TEXT NOT NULL CHECK (name <> ''),
  tax_id TEXT NOT NULL CHECK (tax_id <> ''),
  country TEXT NOT NULL CHECK (length(country) = 2),
  domicile TEXT,
  city TEXT,
  currency TEXT NOT NULL REFERENCES currencies(code),
  value_dec31_minor INTEGER CHECK (value_dec31_minor >= 0),
  gains_minor INTEGER CHECK (gains_minor >= 0),
  losses_minor INTEGER CHECK (losses_minor >= 0),
  dividends_minor INTEGER CHECK (dividends_minor >= 0),
  tax_paid_minor INTEGER CHECK (tax_paid_minor >= 0),
  PRIMARY KEY (file_id, ordinal),
  CHECK (
    (operation = 13 AND value_dec31_minor IS NOT NULL AND gains_minor IS NOT NULL AND losses_minor IS NOT NULL
      AND domicile IS NULL AND city IS NULL AND dividends_minor IS NULL AND tax_paid_minor IS NULL)
    OR (operation = 10 AND dividends_minor IS NOT NULL AND tax_paid_minor IS NOT NULL AND domicile IS NOT NULL AND city IS NOT NULL
      AND value_dec31_minor IS NULL AND gains_minor IS NULL AND losses_minor IS NULL)
  )
)
