-- What each Buda wallet row is (a peso deposit, a withdrawal, the peso leg of a coin buy or sale)
-- lived in the movement's note (`import:buda|<kind>`); readers branched on it. It moves into a table
-- of its own, beside `crypto_movement_kinds` (the coin legs), so the note is provenance only.

CREATE TABLE buda_wallet_movement_kinds (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('abono', 'retiro', 'buy', 'sell'))
);

INSERT INTO buda_wallet_movement_kinds (movement_id, kind)
SELECT id, substr(note, 13) FROM movements
WHERE note IN ('import:buda|abono', 'import:buda|retiro', 'import:buda|buy', 'import:buda|sell');
