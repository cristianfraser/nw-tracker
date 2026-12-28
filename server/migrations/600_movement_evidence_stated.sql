-- What document wrote a movement is stated by its writer on the row's evidence, no longer read from the
-- prefix of its note (flows/movementEvidence.ts). The rows on file keep the evidence they have: it is
-- what the note said when each was written. A mirror conversion's deleted legs have only their notes,
-- so the document of each is kept beside them (the hook reads it once, for an undo to state again),
-- and whether its note was the app's own words (602).
ALTER TABLE movement_mirror_merges ADD COLUMN out_source_kind TEXT;
ALTER TABLE movement_mirror_merges ADD COLUMN out_document_key TEXT;
ALTER TABLE movement_mirror_merges ADD COLUMN in_source_kind TEXT;
ALTER TABLE movement_mirror_merges ADD COLUMN in_document_key TEXT;
ALTER TABLE movement_mirror_merges ADD COLUMN out_note_generated INTEGER NOT NULL DEFAULT 0 CHECK (out_note_generated IN (0, 1));
ALTER TABLE movement_mirror_merges ADD COLUMN in_note_generated INTEGER NOT NULL DEFAULT 0 CHECK (in_note_generated IN (0, 1));
