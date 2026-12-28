-- Money a broker's documents say entered or left its cash and that no movement holds yet (`brokerUnbookedCash.ts`): the rows
-- of a mail or of a list read that wait for a ticker, an account or a person. `amount_minor` NULL: the document states none.
CREATE TABLE broker_unbooked_cash (
  id INTEGER PRIMARY KEY,
  broker TEXT NOT NULL,
  document_kind TEXT NOT NULL CHECK (document_kind IN ('mail', 'list')),
  document_key TEXT NOT NULL,
  flow_kind TEXT CHECK (flow_kind IS NULL OR flow_kind IN ('stock_buy', 'stock_sell', 'dividend_payout', 'fx_exchange', 'savings_earnings', 'cash_fee')),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  currency TEXT NOT NULL REFERENCES currencies(code),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR (typeof(amount_minor) = 'integer' AND amount_minor > 0))
);
CREATE INDEX idx_broker_unbooked_cash_document ON broker_unbooked_cash(broker, document_key);

-- The last write order (`flow_first_seen.first_seen_seq`) before the listing that dropped an annulled purchase: a charge first
-- seen above it was not listed beside the purchase (`cards/renamedRelistings.ts`). NULL: not dropped by a listing.
ALTER TABLE cc_annulled_purchases ADD COLUMN dropped_after_seq INTEGER;
-- The day of the last listing that showed the purchase: the bank dropped it between that day and `annulled_on`. NULL: not on record.
ALTER TABLE cc_annulled_purchases ADD COLUMN last_listed_on TEXT;
UPDATE cc_annulled_purchases
SET dropped_after_seq = (SELECT COALESCE(MAX(f.first_seen_seq), 0) FROM flow_first_seen f WHERE datetime(f.first_seen_at) <= cc_annulled_purchases.created_at)
WHERE basis IN ('feed_drop', 'cupo_gap');

-- The last listing that showed each line of a card's open bucket, and the newest write order once it was written.
CREATE TABLE card_line_last_listed (
  line_id INTEGER PRIMARY KEY REFERENCES cc_statement_lines(id) ON DELETE CASCADE,
  listed_on TEXT NOT NULL CHECK (listed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  through_seq INTEGER NOT NULL
);

-- A dropped purchase joined to the row the bank listed it again as (`flow_id`), and what was filed on each before (JSON, by
-- table): the join is undone from it when the purchase is listed again under its own name.
CREATE TABLE cc_relisted_purchases (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  merchant TEXT NOT NULL,
  purchase_date TEXT NOT NULL CHECK (purchase_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  settled_after_seq INTEGER NOT NULL,
  filed_json TEXT NOT NULL
);
CREATE INDEX idx_cc_relisted_purchases_account ON cc_relisted_purchases(account_id);
CREATE INDEX idx_cc_relisted_purchases_flow ON cc_relisted_purchases(flow_id);

-- The withdrawals Fintual's mails say were paid into a bank account, as each mail states them (`fintualPaidWithdrawals.ts`): a
-- bank document read after the mail asks them again for the credit that is theirs.
CREATE TABLE fintual_paid_withdrawals (
  message_id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  subject TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('withdrawal_paid', 'cash_returned')),
  goal_name TEXT,
  goal_apv_regime TEXT CHECK (goal_apv_regime IS NULL OR goal_apv_regime IN ('a', 'b')),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  units TEXT,
  destination_account TEXT,
  executed_on TEXT
);

-- The hook (`migrationHooks/unbookedBrokerCash604.ts`) installs the new table's write triggers and the column's.
