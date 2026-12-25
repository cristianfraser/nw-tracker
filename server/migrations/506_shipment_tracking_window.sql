-- A shipment nothing has spoken of for longer than carriers keep tracking data is past its tracking
-- window (shipments.ts, TRACKING_WINDOW_DAYS): not read, not asked about. `last_news_on` is the day
-- of the latest mail about it (or of a carrier or number set by hand), `tracking_window_passed_on`
-- the day the app found it past the window.
ALTER TABLE shipments ADD COLUMN last_news_on TEXT CHECK (last_news_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]');
ALTER TABLE shipments ADD COLUMN tracking_window_passed_on TEXT CHECK (tracking_window_passed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]');
-- Rows already on file: the latest mail that stated a date carries its own time. Apple's shipping
-- mail states none, and Apple ships within weeks of the order, so its order day stands in. Any other
-- store can ship months after the order (EDEN preorders), so its rows stay NULL, which is in window.
UPDATE shipments SET last_news_on = COALESCE(
  (SELECT substr(MAX(r.read_at), 1, 10) FROM shipment_date_readings r
    WHERE r.shipment_id = shipments.id AND r.source IN ('store_mail', 'courier_mail')),
  (SELECT o.ordered_on FROM purchase_orders o WHERE o.id = shipments.order_id AND o.store = 'apple_store')
);
-- 17TRACK's code for DHL Express, from its public carrier list
-- (res.17track.net/asset/carrier/info/apicarrier.all.csv, read 2026-12-25).
INSERT INTO track17_printed_carriers (printed_key, track17_carrier, track17_name) VALUES ('dhl express', 100001, 'DHL Express')
