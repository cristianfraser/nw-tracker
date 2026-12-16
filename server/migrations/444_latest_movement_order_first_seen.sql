-- «Últimos movimientos» orders by first seen alone (latestMovementOrder.ts): the arrival batch and
-- the estimated moment are no longer order inputs, so the order log drops them. Snapshots taken
-- under the old order are deleted: compared with the first snapshot under the new one they would
-- read as rows that swapped places with no input changed.

DELETE FROM latest_movement_order_snapshot_rows;
DELETE FROM latest_movement_order_snapshots;
ALTER TABLE latest_movement_order_snapshot_rows DROP COLUMN batch_at_ms;
ALTER TABLE latest_movement_order_snapshot_rows DROP COLUMN happened_ms;
