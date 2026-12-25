-- Which transfers the app made by itself from two bank rows (ownTraspasoSettle.ts), so the mirrors
-- panel can list them and undo them. 0 is every other conversion: a pair a person confirmed, a card payment.
ALTER TABLE movement_mirror_merges ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1));
