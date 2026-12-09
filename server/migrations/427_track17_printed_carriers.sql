-- Deliveries: 17TRACK cannot detect every carrier from the number alone (a fresh label of a small
-- forwarder), and a registration it cannot place spends nothing and reads nothing. A store's mail
-- names the shipping service it used («shipped via <name>», `shipments.carrier_printed`); this table
-- maps such a printed name to the 17TRACK carrier code behind it, which the 17TRACK reader passes
-- when it registers the number (docs/deliveries-plan.md). `printed_key` is the printed name with
-- accents folded, spaces collapsed and lowercased (`printedCarrierKey`, server `shipments.ts`).
-- EDEN (Sandbag's shop) prints «Renewal Logistics» for parcels Asendia USA carries (ePost Global
-- labels «GPSISP…US», read by Asendia's tracker and by 17TRACK under carrier 100016).

CREATE TABLE track17_printed_carriers (
  printed_key TEXT PRIMARY KEY CHECK (length(printed_key) > 0 AND printed_key = lower(trim(printed_key))),
  track17_carrier INTEGER NOT NULL CHECK (track17_carrier > 0),
  track17_name TEXT NOT NULL CHECK (length(trim(track17_name)) > 0)
);

INSERT INTO track17_printed_carriers (printed_key, track17_carrier, track17_name) VALUES
  ('renewal logistics', 100016, 'Asendia USA')
