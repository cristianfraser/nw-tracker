-- Which rule paired each automatic transfer (automaticMirrorSettle.ts). A pair made because a line names
-- the other account (`named_counterpart`) is judged again on every settle; the other two are final.
CREATE TABLE automatic_mirror_rules (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (rule IN ('own_traspaso', 'manual_link', 'named_counterpart'))
);
INSERT INTO automatic_mirror_rules (transfer_movement_id, rule)
  SELECT transfer_movement_id, 'own_traspaso' FROM movement_mirror_merges WHERE automatic = 1;

-- The deposit link a person had made between the two legs of a converted pair (a `funded_deposit` row of
-- flow_links): the transfer replaces it, and an undo gives it back.
CREATE TABLE movement_mirror_merge_links (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  portion TEXT NOT NULL,
  piece_seq INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  payment_clp INTEGER,
  amortization_clp INTEGER,
  created_at TEXT NOT NULL
);
