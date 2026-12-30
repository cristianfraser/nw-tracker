-- 1: the statement's own figures say its reading left something out (`cards/statementVerification.ts`), so its lines are not
-- offered for acceptance as they stand. The next statement import fills it for the statements on file.
ALTER TABLE cc_statement_verifications ADD COLUMN reading_incomplete INTEGER NOT NULL DEFAULT 0 CHECK (reading_incomplete IN (0, 1));
