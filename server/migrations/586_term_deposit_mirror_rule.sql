-- A term deposit's opening or payout pairs by itself with the checking line that names it
-- (termDepositPairs.ts), and is judged again on every settle, as `named_counterpart` is.
CREATE TABLE automatic_mirror_rules_new (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (rule IN ('own_traspaso', 'manual_link', 'named_counterpart', 'term_deposit'))
);
INSERT INTO automatic_mirror_rules_new (transfer_movement_id, rule)
  SELECT transfer_movement_id, rule FROM automatic_mirror_rules;
DROP TABLE automatic_mirror_rules;
ALTER TABLE automatic_mirror_rules_new RENAME TO automatic_mirror_rules;
