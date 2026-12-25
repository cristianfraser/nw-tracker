-- The arrivals from an earlier manager that no account on file could have sent, each counted by an opening-balance
-- movement (pensionManagerTransfers.ts). They stay candidates: judged again on every read, as the matcher's transfers
-- are. What an account held before its first row, which no certificate prints, stays in pension_opening_movements.
CREATE TABLE pension_arrival_openings (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE
);
-- An opening on the day a certificate's arrival was recorded is that arrival. One recorded before migration 550 has
-- nothing that says which it is, until a read lists the arrival again.
INSERT INTO pension_arrival_openings (movement_id)
  SELECT o.movement_id FROM pension_opening_movements o JOIN movements m ON m.id = o.movement_id
   WHERE EXISTS (SELECT 1 FROM pension_arrival_statements s WHERE s.account_id = o.account_id AND s.arrived_on = m.occurred_on);
DELETE FROM pension_opening_movements WHERE movement_id IN (SELECT movement_id FROM pension_arrival_openings);
