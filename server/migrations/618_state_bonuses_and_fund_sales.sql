-- What a person said of a deposit of an APV régimen A: the State's bonus, or their own money (`stateBonuses.ts`). It names the
-- deposit by what the documents state of it, not by its row: a mail's row takes the place of the certificado's.
CREATE TABLE state_bonus_answers (
  id INTEGER PRIMARY KEY,
  -- The account's import key when it was answered: it only tells apart two deposits that state the same.
  account_key TEXT NOT NULL,
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  units REAL CHECK (units > 0),
  is_bonus INTEGER NOT NULL CHECK (is_bonus IN (0, 1)),
  -- A document that names as the bonus what the person called their own money: `asks` until they answer again.
  contradicted TEXT CHECK (contradicted IN ('asks', 'answered')),
  answered_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (contradicted IS NULL OR is_bonus = 0)
);

-- The sale of a fund goal's cuotas that a mail paid, apart from its payment (`fintualFundSales.ts`): the day it was sold, by
-- the strongest source on file, and the row that takes the cuotas out of the goal that day. That row is NULL while the
-- payment's own rows carry the cuotas (sold and paid on one day, or no day proven), and is the mail's one row when the sale
-- was paid into Fintual's own peso balance. A sale booked before this table has no row here.
CREATE TABLE fund_sales (
  message_id TEXT PRIMARY KEY CHECK (message_id <> ''),
  sale_movement_id INTEGER UNIQUE REFERENCES movements(id) ON DELETE SET NULL,
  goal_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  units REAL NOT NULL CHECK (units > 0),
  paid_to TEXT NOT NULL CHECK (paid_to IN ('bank', 'balance')),
  paid_on TEXT NOT NULL,
  sold_on TEXT NOT NULL CHECK (sold_on <= paid_on),
  -- `payment`: nothing on file proves the day, so it is the payment's.
  basis TEXT NOT NULL CHECK (basis IN ('certificado', 'price', 'payment'))
);
-- The rows that paid a sale into a bank account, several when the bank received it in parts, with the cuotas each carries while
-- the sale has no row of its own.
CREATE TABLE fund_sale_payments (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES fund_sales(message_id) ON DELETE CASCADE,
  units REAL NOT NULL CHECK (units > 0)
);
CREATE INDEX fund_sale_payments_sale ON fund_sale_payments (message_id);

-- The withdrawals a certificado prints, kept: a mail's row takes the place of the certificado's, and with it the day of the sale.
CREATE TABLE fintual_certificado_sales (
  goal_id TEXT NOT NULL,
  sold_on TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  units REAL NOT NULL CHECK (units > 0),
  PRIMARY KEY (goal_id, sold_on, position)
);
