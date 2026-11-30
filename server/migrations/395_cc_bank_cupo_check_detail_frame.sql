-- Stored cupo-check verdicts (`cc_bank_cupo_checks.detail`, JSON) written before a card's owed
-- figures named its billing frame carry the frame side under `owed.clp`. The current shape keeps it
-- under `owed.frame`, with the frame's currency (`ccOwedByCurrency.ts`, docs/card-billing-frame-plan.md
-- wave 2). Every verdict written so far is a peso-frame card's, so the old block is the peso one.
-- Rewrite the old rows once, so the report reads one shape.
UPDATE cc_bank_cupo_checks
SET detail = json_remove(
  json_set(detail, '$.owed.frame', json(json_patch(json_object('currency', 'clp'), json_extract(detail, '$.owed.clp')))),
  '$.owed.clp'
)
WHERE json_type(detail, '$.owed.clp') = 'object'
  AND json_type(detail, '$.owed.frame') IS NULL;
