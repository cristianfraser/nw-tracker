-- A bank's «N cuotas sin interés en todo» promotions, as its promotion page stated them
-- (docs/history/santander-promos-calendar-plan.md §3; ingest kind `card.promotions`). One row per promotion
-- the page named: a re-read bumps `last_seen_at`, nothing is deleted when a read misses it. A page
-- that states only its end leaves `valid_from` null (the calendar starts it on `first_seen_at`).
-- `raw_text` is the validity sentence as printed: the identity of a re-read of the same wording.

CREATE TABLE card_promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issuer TEXT NOT NULL CHECK (issuer IN ('santander')),
  source_url TEXT NOT NULL CHECK (length(trim(source_url)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  installments INTEGER NOT NULL CHECK (installments >= 2),
  valid_from TEXT CHECK (valid_from IS NULL OR valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_until TEXT NOT NULL CHECK (valid_until GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  raw_text TEXT NOT NULL CHECK (length(trim(raw_text)) > 0),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (issuer, source_url, valid_until),
  CHECK (valid_from IS NULL OR valid_from <= valid_until)
)
