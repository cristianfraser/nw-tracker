-- How each card statement's parsed lines were verified (cards/statementVerification.ts): by a
-- printed total they reproduce, by the close the card feed saw, or by the opening balance its
-- successor prints. `verified_by` NULL is a statement on file unverified, with why
-- (`unverified_kind`); only `no_printed_total` can still be verified, by a successor that arrives.
-- `opening_minor` is the opening balance as printed (NULL: the statement prints none, which
-- cc_statements stores as 0), `lines_minor` what its lines bill: the operands of the successor
-- check, kept so a successor imported later settles it without reading the document again.
-- A statement imported before this table has no row until an import reads it again.
CREATE TABLE cc_statement_verifications (
  statement_id INTEGER PRIMARY KEY REFERENCES cc_statements(id) ON DELETE CASCADE,
  verified_by TEXT CHECK (verified_by IN ('printed_total', 'feed_close', 'successor_opening')),
  unverified_kind TEXT CHECK (unverified_kind IN ('no_printed_total', 'scan_misses_figure', 'figures_not_reproduced', 'successor_differs')),
  unverified_reason TEXT,
  opening_minor INTEGER CHECK (typeof(opening_minor) = 'integer' OR opening_minor IS NULL),
  lines_minor INTEGER NOT NULL CHECK (typeof(lines_minor) = 'integer'),
  successor_statement_id INTEGER REFERENCES cc_statements(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((verified_by IS NULL) = (unverified_kind IS NOT NULL)),
  CHECK ((verified_by IS NULL) = (unverified_reason IS NOT NULL))
)
