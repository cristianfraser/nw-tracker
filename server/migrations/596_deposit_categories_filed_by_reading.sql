-- Reading the expense lines no longer files «deposits» on a debit it matched to a deposit: the match says so each time.
-- The rows it left would hold the category after the match is gone.
--
-- First, the ones 592 marked as the app's that only a person can have filed: the matcher never takes a transfer that
-- prints whom it was paid to (Fintual, the reserva, the client's own
-- account at a bank and the bank's words for «somebody at a bank» aside). A loan's own payments keep theirs (their link
-- names the cuota).
UPDATE flow_categories SET set_by = 'person'
WHERE set_by = 'automatic'
  AND category_id IN (SELECT id FROM cc_expense_categories WHERE slug = 'deposits')
  AND flow_id NOT IN (SELECT flow_id FROM flow_links WHERE kind = 'funded_deposit' AND depto_cuota IS NOT NULL)
  AND flow_id IN (
    SELECT m.flow_id FROM movements m JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
    WHERE m.account_id IS NOT NULL AND m.amount_minor < 0
      AND e.stated_description LIKE '%transf a %' AND e.stated_description NOT LIKE '%fintual%'
      AND e.stated_description NOT LIKE '%reserva%' AND e.stated_description NOT LIKE '%santander%' AND e.stated_description NOT LIKE '%banco%'
      AND e.stated_description NOT LIKE '%bco%' AND e.stated_description NOT LIKE '%tercero%'
  );

DELETE FROM flow_categories
WHERE set_by = 'automatic'
  AND category_id IN (SELECT id FROM cc_expense_categories WHERE slug = 'deposits')
  AND flow_id NOT IN (SELECT flow_id FROM flow_links WHERE kind = 'funded_deposit' AND depto_cuota IS NOT NULL)
  AND flow_id IN (SELECT m.flow_id FROM movements m WHERE m.account_id IS NOT NULL AND m.amount_minor < 0);
