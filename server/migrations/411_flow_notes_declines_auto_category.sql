-- A purchase whose automatic category the user cleared is marked in a column, no longer by a
-- machine line in the note text; the hook moves the marks and drops the importer's
-- `auto:additional-card|…` note lines.
ALTER TABLE flow_notes ADD COLUMN declines_auto_category INTEGER NOT NULL DEFAULT 0 CHECK (declines_auto_category IN (0, 1))
