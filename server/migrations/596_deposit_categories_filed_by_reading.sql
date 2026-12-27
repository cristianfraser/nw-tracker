-- Reading the expense lines no longer files «deposits» on a debit it matched to a deposit: the match says so each time.
-- The rows it left would hold the category after the match is gone. Nothing on file proves that a person filed one of
-- them (592), so none is made a person's: what the match no longer explains is asked on the deposits reconciliation.
-- A loan's own payments keep theirs (their link names the cuota).
DELETE FROM flow_categories
WHERE set_by = 'automatic'
  AND category_id IN (SELECT id FROM cc_expense_categories WHERE slug = 'deposits')
  AND flow_id NOT IN (SELECT flow_id FROM flow_links WHERE kind = 'funded_deposit' AND depto_cuota IS NOT NULL)
  AND flow_id IN (SELECT m.flow_id FROM movements m WHERE m.account_id IS NOT NULL AND m.amount_minor < 0);
