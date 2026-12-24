-- `rate_row_sources` also covers the dólar observado (`fx_daily_bcentral`), which an install with no
-- Banco Central account reads from the SII's table (`sii_observado`), and a day entered by hand
-- (`manual`: the year-end day the SII leaves blank). The table is rebuilt for its two CHECKs; nothing
-- references it.
CREATE TABLE rate_row_sources_500 (
  series TEXT NOT NULL CHECK (series IN ('uf_daily', 'utm_daily', 'fx_daily_bcentral')),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source TEXT NOT NULL CHECK (source IN ('bcentral', 'sii', 'manual')),
  PRIMARY KEY (series, date)
) WITHOUT ROWID;
INSERT INTO rate_row_sources_500 (series, date, source) SELECT series, date, source FROM rate_row_sources;
DROP TABLE rate_row_sources;
ALTER TABLE rate_row_sources_500 RENAME TO rate_row_sources;
