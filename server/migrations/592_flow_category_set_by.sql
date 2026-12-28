-- Who filed a category on a flow: reading the expenses by itself, or a person. A broker's match may be taken
-- back over the first and never over the second (brokerMailTransfers.ts).
ALTER TABLE flow_categories ADD COLUMN set_by TEXT NOT NULL DEFAULT 'automatic' CHECK (set_by IN ('automatic', 'person'));

-- The rows on file never said. Only what the app itself files on a bank line, with no other sign of a person,
-- is taken as its own: none on a line printed as a transfer (the hook keeps only those the app must have written), internal transfer, deposits beside its automatic link.
UPDATE flow_categories SET set_by = 'person'
  WHERE EXISTS (SELECT 1 FROM flow_notes n WHERE n.flow_id = flow_categories.flow_id AND n.notes <> '')
    -- What was spent of a withdrawal taken in cash is filed by a person alone (`cashWithdrawals.ts`).
    OR EXISTS (SELECT 1 FROM flow_cash_withdrawals c WHERE c.flow_id = flow_categories.flow_id)
    OR EXISTS (SELECT 1 FROM flow_big_groups g WHERE g.flow_id = flow_categories.flow_id)
    OR EXISTS (SELECT 1 FROM flow_parts p WHERE p.flow_id = flow_categories.flow_id AND p.kind <> 'bank_fee')
    OR EXISTS (SELECT 1 FROM flow_links l WHERE l.flow_id = flow_categories.flow_id AND l.link_source = 'manual')
    OR (category_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM flow_evidence e WHERE e.flow_id = flow_categories.flow_id AND e.source_table = 'movements' AND e.stated_description LIKE '%transf%'))
    OR (category_id IS NOT NULL AND category_id NOT IN (SELECT id FROM cc_expense_categories WHERE slug IN ('checking_internal_transfer', 'deposits')))
    OR (category_id IN (SELECT id FROM cc_expense_categories WHERE slug = 'deposits') AND NOT EXISTS (
      SELECT 1 FROM flow_links l WHERE l.flow_id = flow_categories.flow_id AND l.kind = 'funded_deposit' AND l.link_source = 'auto'));
