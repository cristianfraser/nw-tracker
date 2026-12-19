-- A triage fix may set a fact instead of writing a movement (docs/condition-triage-plan.md 4.1): a
-- DJ 1929 interest payer or an instrument's issuer address, as a broker's own 1929 file prints it.
-- Each fact a fix set is kept here with the value before and after it, so an Undo puts the old one
-- back only while the fact is still what the fix wrote. The two kinds of fix start at asking.

CREATE TABLE condition_fix_facts (
  finding_id INTEGER NOT NULL REFERENCES condition_findings(id) ON DELETE CASCADE,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('dj1929_interest_payer_set', 'instrument_issuer_set')),
  subject TEXT NOT NULL CHECK (subject <> ''),
  before_json TEXT,
  after_json TEXT NOT NULL,
  PRIMARY KEY (finding_id, action_kind, subject)
);

INSERT INTO triage_fix_patterns (pattern, mode, confirmed_in_a_row) VALUES ('dj1929.interest_payer_from_file', 'ask', 0);
INSERT INTO triage_fix_patterns (pattern, mode, confirmed_in_a_row) VALUES ('dj1929.issuer_from_file', 'ask', 0);
