-- Who published each stored UF day and UTM month (sbifSyncDb.ts): Banco Central's API or the SII's
-- tables. Beside `uf_daily` / `utm_daily`, not a column of theirs: the demo market asset carries those
-- tables and is refused when its columns differ from the schema's. A row with no entry here was
-- stored before the source was recorded, or by the demo's loader. `series` is the rate table's name. Provenance only: nothing shown
-- reads it, so it is not logged.
CREATE TABLE rate_row_sources (
  series TEXT NOT NULL CHECK (series IN ('uf_daily', 'utm_daily')),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source TEXT NOT NULL CHECK (source IN ('bcentral', 'sii')),
  PRIMARY KEY (series, date)
) WITHOUT ROWID;
