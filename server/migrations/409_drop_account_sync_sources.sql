-- Which market sync sources keep an account current is inferred from the account's own columns
-- (import key, ticker, fund series) when read (`accountSyncSources.ts`). The stored copy was seeded
-- only into an empty table, so accounts created later had no links; it goes, with its triggers.

DROP TABLE account_sync_sources;
