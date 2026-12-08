-- The shipment tracker stamps shipments.tracked_at on every carrier read (hourly while a parcel is
-- on its way) and carrier_asked_at once per question; no cached payload reads either. The hook
-- re-creates the shipments update write-log trigger without them (markInputTriggers.ts
-- UNLOGGED_COLUMNS), so a read that changes nothing else drops no cache.
SELECT 1
