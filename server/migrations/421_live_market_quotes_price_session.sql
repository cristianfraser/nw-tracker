-- Off-hours US stock prices (docs/off-hours-prices-plan.md Phase 1). From 2026-12-06 US
-- exchanges trade pre-market, post-market and overnight; the stream's off-hours trades are kept
-- in their own rows, apart from the regular session's, so the official close and every regular
-- reader stay exactly as they were.
--   price_session: the session a row's price was traded in ('regular' for every existing row,
--     every poll row and every fx row).
--   traded_at: the trade time from the tick or the chart's regularMarketTime (ISO UTC), never
--     the fetch time; a re-stamp moves fetched_at only. NULL on fx rows and on rows written
--     before this migration.
-- live_market_quotes is an unlogged bookkeeping table (markInputTriggers.ts): no triggers.
ALTER TABLE live_market_quotes ADD COLUMN price_session TEXT NOT NULL DEFAULT 'regular'
  CHECK (price_session IN ('regular', 'pre', 'post', 'overnight'));
ALTER TABLE live_market_quotes ADD COLUMN traded_at TEXT;
CREATE INDEX IF NOT EXISTS idx_live_market_quotes_off_hours
  ON live_market_quotes (symbol, traded_at DESC) WHERE price_session <> 'regular';
