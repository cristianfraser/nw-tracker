-- A plan converted from a card line knows its line by the line on its own flow (the conversion
-- folds the line's flow into the plan's and the line stays on file there; migration 388 keyed such a
-- plan by its id), so the column migration 278 added to name it is read by nothing: it goes, with its
-- index. Nothing else in the schema names the column, so the table is not rebuilt.
DROP INDEX IF EXISTS idx_cc_inst_purchases_source_line;
ALTER TABLE cc_installment_purchases DROP COLUMN source_line_id
