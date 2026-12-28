-- A commission or gain written to land the unemployment fund's units on a printed balance is known by its
-- row here, no longer by the start of its note; a certificate's contribution by the month it paid
-- (pension_contribution_periods). The hook reads the notes on file once and puts back the triggers.
CREATE TABLE unemployment_fund_statement_movements_new (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  part TEXT NOT NULL CHECK (part IN ('contributions', 'withdrawal', 'brought_forward', 'true_up'))
);
INSERT INTO unemployment_fund_statement_movements_new (movement_id, part) SELECT movement_id, part FROM unemployment_fund_statement_movements;
DROP TABLE unemployment_fund_statement_movements;
ALTER TABLE unemployment_fund_statement_movements_new RENAME TO unemployment_fund_statement_movements;
