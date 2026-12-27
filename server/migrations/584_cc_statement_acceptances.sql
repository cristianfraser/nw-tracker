-- A person's «its lines stand as they are» on a card statement no check could verify (cards/statementAcceptance.ts).
-- Kept apart from cc_statement_verifications, which holds only what a check found: an acceptance is no verification.
-- `basis` is a hash of what was accepted (the statement's printed figures, its lines, why it is unverified): the
-- acceptance covers the statement only while the same hash comes out of what is on file. `unverified_kind` and
-- `unverified_reason` keep, for people, what the statement said when it was accepted.
CREATE TABLE cc_statement_acceptances (
  statement_id INTEGER PRIMARY KEY REFERENCES cc_statements(id) ON DELETE CASCADE,
  basis TEXT NOT NULL,
  unverified_kind TEXT NOT NULL CHECK (unverified_kind IN ('no_printed_total', 'scan_misses_figure', 'figures_not_reproduced', 'successor_differs')),
  unverified_reason TEXT NOT NULL,
  accepted_by TEXT NOT NULL DEFAULT 'person' CHECK (accepted_by IN ('person')),
  accepted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
