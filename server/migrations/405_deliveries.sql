-- Goods bought online on their way (docs/deliveries-plan.md §2.1, `shipments.ts`): an order, its
-- shipments, and every delivery date anyone stated for a shipment (never overwritten, the shown
-- date is the latest reading). Written at import from structured mail and carrier fields, or by
-- hand. Never money: nothing here reaches a flow, balance or valuation. The hook adds the write-log
-- triggers so the calendar drops on a write.
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store TEXT NOT NULL CHECK (store IN ('micoca_cola', 'apple_store')),
  order_ref TEXT NOT NULL CHECK (length(trim(order_ref)) > 0),
  order_key TEXT NOT NULL CHECK (length(order_key) > 0 AND order_key NOT GLOB '*[^A-Za-z0-9]*'),
  ordered_on TEXT NOT NULL CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source_ref TEXT NOT NULL CHECK (length(source_ref) > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (store, order_key)
);

CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  shipment_ref TEXT NOT NULL CHECK (length(trim(shipment_ref)) > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  carrier TEXT CHECK (carrier IN ('dhl_supply_chain_cl')),
  carrier_printed TEXT,
  tracking_ref TEXT,
  tracking_enabled INTEGER NOT NULL DEFAULT 1 CHECK (tracking_enabled IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('expected', 'in_transit', 'delivered', 'cancelled')),
  delivered_on TEXT,
  closed_by TEXT CHECK (closed_by IN ('mail', 'carrier', 'hand')),
  closed_at TEXT,
  tracked_at TEXT,
  carrier_asked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (order_id, shipment_ref),
  CHECK ((state IN ('delivered', 'cancelled')) = (closed_by IS NOT NULL)),
  CHECK ((state IN ('delivered', 'cancelled')) = (closed_at IS NOT NULL)),
  CHECK ((state = 'delivered') = (delivered_on IS NOT NULL)),
  CHECK (carrier IS NULL OR tracking_ref IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS shipment_date_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('store_mail', 'courier_mail', 'carrier', 'hand')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) > 0),
  read_at TEXT NOT NULL,
  date_from TEXT NOT NULL CHECK (date_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  date_to TEXT NOT NULL CHECK (date_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  precision TEXT NOT NULL CHECK (precision IN ('day', 'range', 'weekday')),
  status_code TEXT,
  UNIQUE (shipment_id, source, source_ref),
  CHECK (date_from <= date_to),
  CHECK (precision = 'range' OR date_from = date_to)
);

CREATE INDEX IF NOT EXISTS shipment_date_readings_shipment ON shipment_date_readings(shipment_id, read_at);
