-- Seoul, Tokyo and Hong Kong as markets (docs/history/market-data-model-plan.md, phases 5 and 6): the won, the
-- yen and the Hong Kong dollar as currencies (on demand: not display units, their USD pair loaded once
-- an instrument quotes in them, `fxPairsSync.ts`), the three exchanges as `markets` rows trading on the
-- exchange_calendars sessions of the committed reading (XKRX, XTKS, XHKG, 2015–2030; outside them a
-- day throws), and Yahoo's time zones for them. The hook (migrationHooks/asianMarkets445.ts) writes
-- the rows and the sessions. A market with no registered instrument marks no trading day and has no
-- session edges (`listPricedSessionMarketIds`), so the rows change nothing until a ticker is added.
SELECT 1
