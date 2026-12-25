-- Who a bank row says the money went to or came from, in columns (bankCounterpart.ts). A Chilean bank
-- prints it inside the description, a RUT, a name or both, and the importers read it once, when the
-- row is written. A row that prints neither has no row here. The hook states it for the rows on file.
CREATE TABLE bank_row_counterparts (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  rut TEXT CHECK (rut <> ''),
  name TEXT CHECK (name <> ''),
  CHECK (rut IS NOT NULL OR name IS NOT NULL)
);

-- The brokers as a bank prints them (brokerBankLines.ts), the one place a broker's RUT or printed name is held.
-- `value` is written as it is compared, a RUT with its verifier and no zeros in front, a name in capitals
-- without accents. A printed name matches when it is the value or starts with it as whole words.
CREATE TABLE broker_bank_identities (
  broker TEXT NOT NULL CHECK (broker <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('rut', 'name')),
  value TEXT NOT NULL CHECK (value <> ''),
  PRIMARY KEY (kind, value)
) WITHOUT ROWID;

INSERT INTO broker_bank_identities (broker, kind, value) VALUES
  ('fintual', 'rut', '768106274'),
  ('fintual', 'name', 'FINTUAL'),
  ('racional', 'rut', '765136806'),
  ('racional', 'name', 'RACIONAL');
