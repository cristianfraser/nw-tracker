-- The companies that have run the unemployment insurance fund, as a bank prints them: the RUT with its
-- verifier and no zeros in front (unemploymentFundPayments.ts), the one place it is held. The bank cuts
-- the name to «SOCIEDAD AD», which is anybody's, so only the RUT identifies a payment. `name` is for people.
CREATE TABLE unemployment_fund_bank_identities (
  rut TEXT PRIMARY KEY CHECK (rut <> ''),
  name TEXT NOT NULL CHECK (name <> '')
) WITHOUT ROWID;

INSERT INTO unemployment_fund_bank_identities (rut, name) VALUES
  ('762372436', 'Sociedad Administradora de Fondos de Cesantía de Chile II S.A.'),
  ('776016489', 'Sociedad Administradora de Fondos de Cesantía de Chile III S.A.');
