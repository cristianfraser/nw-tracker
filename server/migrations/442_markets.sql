-- Markets as data (docs/history/market-data-model-plan.md, phase 1). One row per market the app values
-- prices on; the session engine (`marketSession.ts`) reads it, so a new exchange is a row, not code.
--   day_basis: which day a price of the market is labelled with — 'session' (the exchange's own
--     trading day), 'chile_calendar' (the Chile calendar day: the Bolsa de Santiago today), 'utc'
--     (the UTC day: crypto).
--   session_source: where its trading days come from — 'holidays' (weekdays that are not a public
--     holiday of `holiday_calendar`, at open_local–close_local), 'sessions' (rows of
--     `market_sessions` inside covered_from..covered_through), 'always' (never closes: crypto).
--   close_grace_minutes: the session counts as closed from close + grace (NYSE's 16:05).
--   past_coverage: a 'sessions' market's day outside its coverage — 'weekdays' (a weekday at the
--     default times) or 'throw'.
--   eod_due_local: the local time the end-of-day run is due after a session's close.
--   off_hours_quotes: the market's pre/post/overnight trades are kept and shown (NYSE only).
--   country: ISO 3166 code of the listing (the US tax rules read it: a US-source dividend); null for crypto.
--   eod_dividends: the end-of-day run reads the dividends and splits with the closes.
--   eod_meta_close: a close is settled only by the bar's own close; until then the chart's meta
--     price stands in (NYSE: the meta can be a print before the closing auction).
--   eod_currency_check: every end-of-day and demo write checks Yahoo's currency against the
--     registered one (an exchange that lists one fund in several currencies: the LSE's pence).
-- A 'chile_calendar' market also reads its live prior close and its week anchor by calendar day,
-- and keeps the bars Yahoo dates on a weekend; a 'session' market reads them by session.
-- The hook seeds the four markets with today's behaviour, the London sessions 2023–2027 and the
-- Yahoo time zones, rebuilds `market_symbols` with `market_kind` referencing `markets`, and installs
-- the write-log triggers.

CREATE TABLE markets (
  id TEXT PRIMARY KEY CHECK (length(id) > 0 AND id NOT GLOB '*[^a-z0-9_]*'),
  time_zone TEXT NOT NULL CHECK (length(trim(time_zone)) > 0),
  calendar_code TEXT,
  day_basis TEXT NOT NULL CHECK (day_basis IN ('session', 'chile_calendar', 'utc')),
  session_source TEXT NOT NULL CHECK (session_source IN ('holidays', 'sessions', 'always')),
  holiday_calendar TEXT REFERENCES holiday_calendars (code),
  open_local TEXT CHECK (open_local IS NULL OR open_local GLOB '[0-2][0-9]:[0-5][0-9]'),
  close_local TEXT CHECK (close_local IS NULL OR close_local GLOB '[0-2][0-9]:[0-5][0-9]'),
  close_grace_minutes INTEGER NOT NULL DEFAULT 0 CHECK (close_grace_minutes BETWEEN 0 AND 60),
  eod_due_local TEXT CHECK (eod_due_local IS NULL OR eod_due_local GLOB '[0-2][0-9]:[0-5][0-9]'),
  off_hours_quotes INTEGER NOT NULL DEFAULT 0 CHECK (off_hours_quotes IN (0, 1)),
  country TEXT CHECK (country IS NULL OR country GLOB '[A-Z][A-Z]'),
  eod_dividends INTEGER NOT NULL DEFAULT 0 CHECK (eod_dividends IN (0, 1)),
  eod_meta_close INTEGER NOT NULL DEFAULT 0 CHECK (eod_meta_close IN (0, 1)),
  eod_currency_check INTEGER NOT NULL DEFAULT 0 CHECK (eod_currency_check IN (0, 1)),
  past_coverage TEXT NOT NULL CHECK (past_coverage IN ('throw', 'weekdays')),
  covered_from TEXT CHECK (covered_from IS NULL OR covered_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  covered_through TEXT CHECK (covered_through IS NULL OR covered_through GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  CHECK ((session_source = 'holidays') = (holiday_calendar IS NOT NULL)),
  CHECK ((session_source = 'always') = (open_local IS NULL AND close_local IS NULL)),
  CHECK ((session_source = 'always') = (day_basis = 'utc')),
  CHECK ((session_source = 'sessions') = (covered_from IS NOT NULL AND covered_through IS NOT NULL)),
  CHECK (covered_from IS NULL OR covered_from <= covered_through)
);

CREATE TABLE market_sessions (
  market TEXT NOT NULL REFERENCES markets (id),
  session_date TEXT NOT NULL CHECK (session_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  open_utc TEXT NOT NULL,
  close_utc TEXT NOT NULL,
  break_start_utc TEXT,
  break_end_utc TEXT,
  PRIMARY KEY (market, session_date),
  CHECK (open_utc < close_utc),
  CHECK ((break_start_utc IS NULL) = (break_end_utc IS NULL)),
  CHECK (break_start_utc IS NULL OR (open_utc < break_start_utc AND break_start_utc < break_end_utc AND break_end_utc < close_utc))
);

CREATE TABLE market_yahoo_zones (
  time_zone TEXT PRIMARY KEY CHECK (length(trim(time_zone)) > 0),
  market TEXT NOT NULL REFERENCES markets (id)
)
