-- Money asked for that has not landed yet (docs/calendar-plan.md §2.3, `pendingArrivals.ts`): a
-- record of a promise, never a movement. Nothing reads it into a balance, flow or valuation; the
-- calendar and the home tile list the pending ones. Written at import from structured fields (a
-- Fintual request mail, a stored dollar withdrawal request), resolved by the movement that lands
-- it, cancelled by the broker's cancellation mail or by hand. The hook adds the write-log triggers.
CREATE TABLE IF NOT EXISTS pending_arrivals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('fintual_mail', 'racional_crawl', 'manual', 'tax_refund')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) > 0),
  requested_at TEXT NOT NULL,
  from_account_id INTEGER REFERENCES accounts(id),
  from_label TEXT NOT NULL CHECK (length(trim(from_label)) > 0),
  to_account_id INTEGER REFERENCES accounts(id),
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_final INTEGER NOT NULL CHECK (amount_final IN (0, 1)),
  expected_on TEXT NOT NULL CHECK (expected_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  expected_on_stated INTEGER NOT NULL CHECK (expected_on_stated IN (0, 1)),
  cancel_until TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'landed', 'cancelled', 'expired')),
  landed_movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  resolved_by TEXT CHECK (resolved_by IN ('movement', 'wire_booking', 'cancel_mail', 'hand', 'first_import')),
  cancel_message_id TEXT,
  resolution_note TEXT,
  resolved_at TEXT,
  late_notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, source_ref),
  CHECK ((state = 'pending') = (resolved_at IS NULL)),
  CHECK ((state = 'pending') = (resolved_by IS NULL)),
  CHECK (landed_movement_id IS NULL OR state = 'landed'),
  CHECK (cancel_message_id IS NULL OR state = 'cancelled')
);

CREATE UNIQUE INDEX IF NOT EXISTS pending_arrivals_landed_movement ON pending_arrivals(landed_movement_id) WHERE landed_movement_id IS NOT NULL;
