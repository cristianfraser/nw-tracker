-- The kind each leg of a converted mirror pair had as its own row (movementMirrorConvert.ts): an undo gives
-- it back, and a pair the app made is judged again by it. NULL: the row stated none.
ALTER TABLE movement_mirror_merges ADD COLUMN out_flow_kind TEXT;
ALTER TABLE movement_mirror_merges ADD COLUMN in_flow_kind TEXT;
