-- The transfers between fund managers the matcher made (pensionManagerTransfers.ts), judged again on every
-- read, with what the transfer itself does not keep of its two sides. One a person entered has no row here.
CREATE TABLE pension_manager_transfer_matches (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  out_occurred_on TEXT NOT NULL CHECK (out_occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  in_amount_minor INTEGER NOT NULL CHECK (in_amount_minor > 0),
  in_currency TEXT NOT NULL REFERENCES currencies(code)
);

-- What a manager's certificate says left an earlier manager, beside each arrival it may explain. Kept so that
-- a side read later is judged by the same evidence as one read before.
CREATE TABLE pension_arrival_statements (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  arrived_on TEXT NOT NULL CHECK (arrived_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  fund TEXT NOT NULL,
  period TEXT NOT NULL,
  cuotas REAL NOT NULL CHECK (cuotas > 0),
  valor_cuota REAL NOT NULL CHECK (valor_cuota > 0),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (account_id, arrived_on, fund, period, cuotas, valor_cuota)
);
