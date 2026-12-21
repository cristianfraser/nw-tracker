-- Money in minor units, step 1 on the card ledger tables (docs/history/money-integers-plan.md §5.1): the cuota
-- plans and their payments, prepayments and feed provenance, manual and planted payments, header
-- payment legs, annulled purchases, traspaso links, the feed close amounts and the facturado payment
-- charges store <column>_minor INTEGER and keep the old name as a generated column. Foreign keys are
-- off (db.ts FOREIGN_KEYS_OFF_MIGRATIONS): cc_installment_purchases is referenced by cascading
-- children. The hook does the rebuilds (migrationHooks/cardLedgerMinor435.ts).
SELECT 1
