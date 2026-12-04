-- Holiday calendars as data (docs/holiday-calendars-plan.md, wave 2). One row per calendar naming the
-- years it covers (a reader refuses a day past the coverage), one row per holiday: `key` names it in the
-- client's `calendar.holidays.*`; `bank_only` marks a bank holiday that is no public holiday (Chile's
-- 31 December). Seeded by the migration's hook; the ingest kind `calendar.holidays` keeps it current.

CREATE TABLE holiday_calendars (
  code TEXT PRIMARY KEY CHECK (length(trim(code)) > 0),
  covered_from_year INTEGER NOT NULL,
  covered_through_year INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  refreshed_at TEXT NOT NULL,
  CHECK (covered_from_year <= covered_through_year)
);

CREATE TABLE holidays (
  calendar TEXT NOT NULL REFERENCES holiday_calendars (code),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  key TEXT NOT NULL CHECK (length(trim(key)) > 0),
  bank_only INTEGER NOT NULL DEFAULT 0 CHECK (bank_only IN (0, 1)),
  PRIMARY KEY (calendar, date)
)
