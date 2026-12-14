-- What the carrier says now, beside the date readings (docs/deliveries-plan.md §2.3): where the
-- goods stand (`carrier_stage`, SHIPMENT_STAGES in the contracts; null = the carrier named none) and
-- its latest event (instant, ISO UTC, and the city it names). Written by each carrier read; the
-- calendar's delivery row reads them. The hook re-creates the shipments update write-log trigger so
-- the new columns are watched (a new stage or event changes what the calendar shows).
ALTER TABLE shipments ADD COLUMN carrier_stage TEXT CHECK (carrier_stage IS NULL OR carrier_stage IN ('label_created', 'in_transit', 'out_for_delivery', 'available_for_pickup', 'delivery_failed', 'held', 'delivered'));
ALTER TABLE shipments ADD COLUMN last_event_at TEXT;
ALTER TABLE shipments ADD COLUMN last_event_place TEXT
