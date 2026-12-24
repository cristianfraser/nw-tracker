-- A converted card payment is found by the card's credit day recorded on its pair
-- (movement_mirror_merges.in_occurred_on), no longer by its transfer's own day, which a payment
-- receipt may now move to the day the money left. Until this migration the transfer's day was that
-- identity, so it is copied once: a pair whose two days had drifted keeps the evidence it has today.
UPDATE movement_mirror_merges
   SET in_occurred_on = (SELECT m.occurred_on FROM movements m WHERE m.id = movement_mirror_merges.transfer_movement_id)
 WHERE in_movement_id IS NULL
   AND in_occurred_on IS NOT (SELECT m.occurred_on FROM movements m WHERE m.id = movement_mirror_merges.transfer_movement_id)
