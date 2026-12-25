-- A balance kept in two funds may reach the new manager's one fund as two arrivals of one day, or leave the same
-- way (none seen yet): a side of a change of manager is told apart by its cuotas too, and so is the arrival a statement stands beside.
CREATE TABLE pension_open_transfers_new (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuotas REAL NOT NULL CHECK (cuotas > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, direction, occurred_on, cuotas)
);
INSERT INTO pension_open_transfers_new (account_id, direction, occurred_on, amount_minor, currency, cuotas, created_at)
  SELECT account_id, direction, occurred_on, amount_minor, currency, cuotas, created_at FROM pension_open_transfers;
DROP TABLE pension_open_transfers;
ALTER TABLE pension_open_transfers_new RENAME TO pension_open_transfers;

CREATE TABLE pension_arrival_statements_new (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  arrived_on TEXT NOT NULL CHECK (arrived_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  arrived_cuotas REAL NOT NULL CHECK (arrived_cuotas > 0),
  fund TEXT NOT NULL,
  period TEXT NOT NULL,
  cuotas REAL NOT NULL CHECK (cuotas > 0),
  valor_cuota REAL NOT NULL CHECK (valor_cuota > 0),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (account_id, arrived_on, arrived_cuotas, fund, period, cuotas, valor_cuota)
);
-- A statement whose arrival is no side any more (a person's transfer dated another day) is evidence of nothing.
INSERT INTO pension_arrival_statements_new (account_id, arrived_on, arrived_cuotas, fund, period, cuotas, valor_cuota, amount_minor, currency)
  SELECT s.account_id, s.arrived_on, a.cuotas, s.fund, s.period, s.cuotas, s.valor_cuota, s.amount_minor, s.currency
    FROM pension_arrival_statements s
    JOIN (SELECT account_id, occurred_on, cuotas FROM pension_open_transfers WHERE direction = 'in'
          UNION SELECT m.account_id, m.occurred_on, m.units_delta FROM pension_arrival_openings o JOIN movements m ON m.id = o.movement_id
          UNION SELECT m.to_account_id, m.occurred_on, m.counter_units_delta FROM pension_manager_transfer_matches x JOIN movements m ON m.id = x.transfer_movement_id) a
      ON a.account_id = s.account_id AND a.occurred_on = s.arrived_on;
DROP TABLE pension_arrival_statements;
ALTER TABLE pension_arrival_statements_new RENAME TO pension_arrival_statements;
