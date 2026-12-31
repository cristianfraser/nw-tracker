-- Deliveries D4 step 3: when a shipment's number was last asked of the store's own page
-- (shipments.ts, shipmentsToLookUp). Not in the change-log trigger: a mark, not a fact.
ALTER TABLE shipments ADD COLUMN looked_up_at TEXT;
-- Amazon prints «Shipped with Chilexpress»: 17TRACK's code for it, from its public carrier list
-- (res.17track.net/asset/carrier/info/apicarrier.all.csv, read 2026-12-31), so the name is never asked about.
INSERT INTO track17_printed_carriers (printed_key, track17_carrier, track17_name) VALUES ('chilexpress', 100278, 'Chilexpress')
