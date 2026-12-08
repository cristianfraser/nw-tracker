-- Deliveries: stores and carriers become rows (docs/deliveries-plan.md), so a new store or carrier is
-- an insert, not a table rebuild. `purchase_stores` names each store the mails are read for,
-- `shipment_carriers` each carrier the app has a tracking reader for (the contracts' PURCHASE_STORES /
-- CARRIER_SLUGS, held to these rows by a test). `purchase_orders` and `shipments` are rebuilt to
-- reference them in place of their CHECK lists, and an order's day becomes nullable: a store's
-- shipping mail may be the first mail of an order and print no order day (it is filled when a mail
-- states it). Foreign keys are off for this migration (db.ts FOREIGN_KEYS_OFF_MIGRATIONS): dropping
-- the old tables with them on would cascade-delete the shipments and their date readings. The hook
-- installs the write-log triggers of the four tables (a dropped table's triggers go with it).

CREATE TABLE purchase_stores (
  slug TEXT PRIMARY KEY CHECK (length(slug) > 0 AND slug NOT GLOB '*[^a-z0-9_]*'),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0)
);

INSERT INTO purchase_stores (slug, name) VALUES
  ('micoca_cola', 'miCoca-Cola'),
  ('apple_store', 'Apple Store');

CREATE TABLE shipment_carriers (
  slug TEXT PRIMARY KEY CHECK (length(slug) > 0 AND slug NOT GLOB '*[^a-z0-9_]*'),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0)
);

INSERT INTO shipment_carriers (slug, name) VALUES
  ('dhl_supply_chain_cl', 'DHL Supply Chain Chile');

CREATE TABLE purchase_orders_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store TEXT NOT NULL REFERENCES purchase_stores(slug),
  order_ref TEXT NOT NULL CHECK (length(trim(order_ref)) > 0),
  order_key TEXT NOT NULL CHECK (length(order_key) > 0 AND order_key NOT GLOB '*[^A-Za-z0-9]*'),
  ordered_on TEXT CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source_ref TEXT NOT NULL CHECK (length(source_ref) > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (store, order_key)
);

INSERT INTO purchase_orders_new (id, store, order_ref, order_key, ordered_on, source_ref, created_at)
  SELECT id, store, order_ref, order_key, ordered_on, source_ref, created_at FROM purchase_orders;

CREATE TABLE shipments_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  shipment_ref TEXT NOT NULL CHECK (length(trim(shipment_ref)) > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  carrier TEXT REFERENCES shipment_carriers(slug),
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

INSERT INTO shipments_new (id, order_id, shipment_ref, label, carrier, carrier_printed, tracking_ref, tracking_enabled, state,
                           delivered_on, closed_by, closed_at, tracked_at, carrier_asked_at, created_at)
  SELECT id, order_id, shipment_ref, label, carrier, carrier_printed, tracking_ref, tracking_enabled, state,
         delivered_on, closed_by, closed_at, tracked_at, carrier_asked_at, created_at FROM shipments;

DROP TABLE shipments;
DROP TABLE purchase_orders;
ALTER TABLE purchase_orders_new RENAME TO purchase_orders;
ALTER TABLE shipments_new RENAME TO shipments
