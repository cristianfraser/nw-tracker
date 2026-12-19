-- Market sessions from the exchange_calendars library (docs/history/market-data-model-plan.md, phase 3): the
-- NYSE moves from its holiday list to stored sessions (early closes at 13:00), London's sessions
-- cover 2015–2030 with its 12:30 half days. The rows come from the committed reading
-- `server/src/marketCalendars/sessionsSeed.json`; the hook (migrationHooks/marketSessions443.ts)
-- writes them, and the `calendar.sessions` ingest keeps them current afterwards. The index lets the
-- session engine ask cheaply whether the market tables changed (marketSession.ts: the newest
-- change-log id of `markets`, `market_sessions`, `market_yahoo_zones`).
CREATE INDEX idx_mark_input_changes_source_id ON mark_input_changes (source, id);
