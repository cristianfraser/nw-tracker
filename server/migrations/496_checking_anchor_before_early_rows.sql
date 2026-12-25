-- A checking ledger's anchor is its first movement. A mail or a receipt could date a row on or before
-- the anchor after the bank had filed that row later (`movement_bank_postings`), and the checking page
-- then failed. From now on recording such a posting moves the anchor (movementWrites.ts,
-- `moveLedgerAnchorBefore`). This moves the ones already left behind to the day before the earliest
-- such row. No amount changes, and a ledger with no such row keeps its anchor.
UPDATE movements
SET occurred_on = (
  SELECT date(MIN(m.occurred_on), '-1 day')
  FROM movement_bank_postings p JOIN movements m ON m.id = p.movement_id
  WHERE p.account_id = movements.account_id AND m.occurred_on <= movements.occurred_on AND p.posted_on > movements.occurred_on
)
WHERE note LIKE 'import:cartola|anchor|%'
  AND EXISTS (
    SELECT 1 FROM movement_bank_postings p JOIN movements m ON m.id = p.movement_id
    WHERE p.account_id = movements.account_id AND m.occurred_on <= movements.occurred_on AND p.posted_on > movements.occurred_on
  );
