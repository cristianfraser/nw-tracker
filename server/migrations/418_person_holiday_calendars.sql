-- Which holiday calendars the calendar surfaces show for this person (docs/holiday-calendars-plan.md,
-- wave 4): `chile` and `nyse` are stored calendars (`holiday_calendars`), `us_bank` is the Federal
-- Reserve's rules (no rows), so the code is a CHECK and no reference. The real person sees Chile and
-- the NYSE; the demo and test generators add `us_bank`.
CREATE TABLE person_holiday_calendars (
  code TEXT PRIMARY KEY CHECK (code IN ('chile', 'nyse', 'us_bank'))
);
INSERT INTO person_holiday_calendars (code) VALUES ('chile'), ('nyse');
