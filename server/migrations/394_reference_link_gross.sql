-- A chart reference line («Disponible» on the Pasivos page) sums other groups' totals. A source
-- that nets the linked credit cards (Efectivo) gave the line cash already net of the cards, while
-- the coverage chart divides the line by a debt total that counts those cards again. `link_gross`
-- makes a link read its source before the card netting.
ALTER TABLE portfolio_group_items ADD COLUMN link_gross INTEGER NOT NULL DEFAULT 0 CHECK (link_gross IN (0, 1));

UPDATE portfolio_group_items SET link_gross = 1
WHERE item_kind = 'linked_group'
  AND group_id IN (
    SELECT id FROM portfolio_groups
    WHERE group_kind = 'reference' AND slug IN ('liabilities_ref_disponible', 'liabilities_ref_disponible_total')
  )
