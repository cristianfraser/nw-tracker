# Holiday calendars: Chile + US on the calendar, from a library, stored in the database

Status: **built** — holidays in the database (migration 417, 171a806d2), the calendars each
person sees, Chile + NYSE + US bank, stacked on the rail and /calendar (migration 418,
1e5d4d443), 2026-12-04; the feriados.cl check as one condition per year (d4c7c20c1, 1fb9bc0f5,
2026-12-16). Open: the rail-dimming option (b) — no code for it was found. Mockup:
`docs/mockups/calendar-rail-dimming.html` (option (b) and the section «Style 2, refined»).

## Goal

1. **Dashboard calendar rail:** a darker tint over the lanes area below the divider (option (b)).
   The range bars stay at full colour.
2. **US holidays on the calendar** (the dashboard rail and `/calendar`), next to Chile's. Each
   person shows a chosen set of calendars:
   - the real person: Chile + NYSE;
   - the demo person: Chile + NYSE + US bank.
3. **Holidays styled per calendar:**
   - Chile: solid red, as now;
   - US NYSE: thin stripes (1.5 px) at 135°;
   - US bank: thicker, sparser stripes (3 px) at 60°.

   A day on several calendars stacks its layers, so each overlap reads as its own mix.
4. **No hand-kept holiday lists.** Chile and NYSE dates come from the Python
   [`holidays`](https://pypi.org/project/holidays/) library. An ingest job reads it now and then
   and writes the result to the database, and runtime reads only the database (GUIDELINES «Runtime
   reads the database only»). The US bank calendar stays as the rules it already is
   (`usBankCalendar.ts`).

## What is there today

- **Chile:** `server/contracts/data/chileHolidays.json` (2025–2030), loaded once by
  `marketHolidays.ts`.
  - `chileHolidayKey` names a day for the calendar and throws past `covered_through_year`.
  - `isChileHoliday` / `isChileBusinessDay` read days past the list as weekdays.
  - About 30 server files use the bank-day predicates.
- **NYSE:** `NYSE_CLOSED_YMD`, a static list for 2024–2027 in `marketHolidays.ts`, read by
  `isNyseTradingDay` (pricing, EOD sync, sessions, Risky Norris proxy, demo market).
- **LSE:** `LSE_CLOSED_YMD`, static for 2023–2027. Out of scope here (see «Later»).
- **US bank:** `usBankCalendar.ts` works out the Federal Reserve holidays from rules (Saturday →
  none, Sunday → Monday). It has no names.
- **Calendar payloads, Chile only:**
  - `upcomingTimeline.ts`: ruler `holidays: {date, key, at}[]`, ruler schema v15;
  - `calendarEvents.ts` `holidayEvents`;
  - `CalendarDayDto.holiday: {key} | null`;
  - names under the client keys `calendar.holidays.<key>`.
- **Lane packing already shares rows:** `upcomingTimeline.ts` places each range on the first row
  it fits (`rowEnds.findIndex(…)`), counting the room a name needs beside a narrow bar
  (`NAME_ROOM` = 25 % of the width). Two ranges land on separate rows only when they overlap,
  bars and side names included. No change is needed.

## Library check (2026-12-04)

### Python `holidays` ([vacanza/holidays](https://github.com/vacanza/holidays): MIT, very active, takes pull requests)

The public-holiday dates were compared with our lists using 0.83, the last release that runs on
Python 3.9. The newest release, 0.110 (needs Python ≥ 3.10), was read from its wheel:

| Calendar | Result |
|---|---|
| Chile public, 2025–2030 | Agrees on every date, except: **no election days**, in 0.110 either (2025-11-16, 2028-07-09 primaries, 2028-10-29, 2029-11-18 are only ours). It **has 2026-06-21 Pueblos Indígenas, which our file is missing** (a Sunday, so bank days are unaffected, but the calendar leaves it unnamed). |
| Chile `bank` category | **Dec 31, «Feriado bancario».** 0.83 drops it from 2025 (Ley Fintec / CMF Res. Ex. 7.671). 0.110 restores it (Ley 21.791, 2025-12-17): the bank holiday is on every year again. Today the app knows Dec 31 only as a special case in `lastChileBankDayOfMonth` (`checkingCartolaMonthBounds.ts:48`); `isChileBusinessDay` counts Dec 31 as a bank day. |
| NYSE, 2024–2027 | Agrees, except the library has **2025-01-09**, the national day of mourning for Jimmy Carter, which our list is missing. Our pricing treats that past NYSE closure as a session. It also lists 2028–2030. |
| US federal (`holidays.US`) | Not the Fed rule: it observes a Saturday holiday on the Friday before (2026-07-03). Keep `usBankCalendar.ts`. |

The 0.83 → 0.110 Dec 31 difference shows two things:

- **The library is often right before we are,** but a release can lag the law. Every changed date
  is reviewed, never applied silently (see «Ingest kind»).
- **"Polling" a library means keeping its pin current.** The data ships in its releases. The job
  runs the pinned version on a schedule, writes whatever it says and reports any date that changed.
  The pin is bumped by hand, like any dependency, and never upgraded unattended. Bump it at least
  once a quarter, and whenever a law changes a holiday.

### npm (checked as an alternative)

| Package | Status | Result |
|---|---|---|
| [`date-holidays`](https://github.com/commenthol/date-holidays) 4.0.0 | Maintained (updated 2026-11), ISC + CC-BY-SA data | **Chile is wrong**: Easter Sunday («Pascua») in place of Holy Saturday every year. Has Dec 31 (`bank`) and 2026-06-21. No election days. US includes observances (Valentine's, Halloween…), which need filtering. **No NYSE.** |
| `nyse-holidays` 1.2.0 | Unmaintained since 2022, rule-based | Misses 2025-01-09 (Carter). |
| `trading-calendar` 1.1.1 | Unmaintained since 2022 | — |

An npm package would let the server compute holidays itself, with no ingest step. No npm package
covers NYSE closures correctly, and the maintained one gets Chile's Easter wrong. So: Python
`holidays`, in ingest.

The Python `exchange_calendars` (XNYS, and XSGO for the Santiago exchange) is maintained too, but
it pulls in pandas, and the `holidays` NYSE calendar already matches. Not needed.

## Design

### Storage (migration)

- **`holiday_calendars(code PRIMARY KEY, covered_from_year, covered_through_year, source, refreshed_at)`**
  - Codes: `cl`, `us_nyse`. `us_bank` stays rules and gets no row.
  - Reference: `REFERENCES` from the holidays table.
- **`holidays(calendar REFERENCES holiday_calendars(code), date, key, bank_only, PRIMARY KEY (calendar, date))`**
  - `key` is the i18n name key (`calendar.holidays.<key>`), never the library's free-text name.
  - `bank_only` (0/1): Chile's Dec 31, closed for banks but not for everyone else. Nothing reads it
    yet: bank-day logic treats it as a holiday, and the calendar shows it. It is kept so a future
    "public holidays only" reader can tell.
- **`person_holiday_calendars(code)`**: which calendars the calendar surfaces show. It holds
  `cl` + `us_nyse` for the real person and `cl` + `us_nyse` + `us_bank` for the demo person.
  - It needs a check that allows `us_bank` too, so it cannot reference `holiday_calendars`. A small
    `CHECK` or its own enum table works.
  - It changes only what is *shown*. Bank-day and trading-day logic always reads its own calendar.
- **Seeding:** migration hook from the current `chileHolidays.json` and `NYSE_CLOSED_YMD`, so
  nothing changes on deploy until the first job run. Then the JSON file and the NYSE set are deleted.

### Ingest kind `calendar.holidays`

- **Script:** a Python script in `ingest/python/` (`holiday_calendars.py`) prints, per calendar,
  the output below.
  - The `holidays` lib is vendored like `.pdf_deps`, in its own folder, `.holidays_deps`.
  - Pinned to **≥ 0.110**, installed for the home server's Python 3.13 (MacPorts). The system 3.9
    stops at 0.83, which lacks Ley 21.791.
  - Chile reads both categories, `public` and `bank`. A `bank`-only day (Dec 31) gets the key
    `bank_holiday` and a `bank_only` flag:
    - the calendar names it «Feriado bancario»;
    - `isChileBusinessDay` treats it as a holiday, the same as the special case in
      `lastChileBankDayOfMonth` does today;
    - that special case (`d.slice(5) !== "12-31"`) is deleted.
  - The output, per calendar:
  - `{calendar, from_year, through_year, library_version, days: [{date, name_en}]}`;
  - Chile: current year − 1 through + 3;
  - NYSE: the same window, through the years the library lists.
- **Ingest side:** maps each library name to our key through a committed table, e.g.
  `"Independence Day" → us_independence_day`, `"Good Friday" → good_friday`.
  - **An unknown name fails the step**, naming the holiday: a new holiday needs its key and an
    `es` + `en` entry in `master.json` first (fail fast; GUIDELINES «Code in English» / i18n).
  - Kind registered in `INGEST_KINDS`, with a zod payload.
- **Server apply:** replaces each calendar's rows inside its window in one transaction and
  updates `holiday_calendars`.
  - Every date added or removed, or whose key changed, is listed in one keyless notification:
    «Holiday calendar changed: cl +2028-…, us_nyse +2025-01-09».
  - **A past date changing on `us_nyse` or `cl` invalidates what depends on it**: trading-day and
    bank-day reads feed daily series, EOD sync and the proxy. Register `holidays` in the change
    log (`cacheRegistry.ts` / `cacheFamilies.ts`) so that dependent caches drop.
- **Schedule:** a step in the nightly run, at most once a week (state file as other weekly-gated
  steps). Its first run on the home server is the cross-check. Expect exactly these differences:
  - Chile + 2026-06-21;
  - Chile + Dec 31 `bank_holiday` every year (new in the table);
  - NYSE + 2025-01-09.

  Anything else gets looked at before it is accepted.
- **A monthly cross-check of Chile against feriados.cl** (the user's own reference: accurate and it
  cites the Biblioteca del Congreso Nacional). A second, smaller step, once a month, reads
  `https://www.feriados.cl/<year>.php` for the current year and the next two and compares it with
  the `cl` rows. It never writes holidays: a difference, or a year the site does not list yet, is
  one keyless notification naming the dates on each side, so the person decides whether the library,
  the election list or the page is right. Failing to read the page raises the same notification, at
  most once per month. This is the check that would have caught Dec 31 in 0.83 and the election
  days.
- **US calendars come from the maintained library alone** (NYSE from `holidays`, the Fed bank
  calendar from `usBankCalendar.ts`'s rules): no scraping, no second source. Libraries with an
  active upstream are trusted more than a page; a US difference between releases shows up in the
  changed-dates notification.
- **Past dates that change:**
  - NYSE 2025-01-09 changes past prices (no session that day), so the first apply must drop the
    affected daily caches.
  - Dec 31 entering `isChileBusinessDay` moves any next or previous bank-day result that crossed a
    Dec 31: card pay-bys, publisher schedules, cartola bounds.

  Wave 2 lists the callers whose stored results could change and checks them against a snapshot
  before deploying.

### Election days (the library has none)

Chile's election days are feriados (Ley 18.700) and the bank-day logic needs them. Options:

- **(a, recommended)** A small committed list `ingest/data/chileElectionDays.json`, the only hand
  data, merged by the ingest script under the key `election_day` / `primary_election_day`. Servel
  sets these about a year ahead; the weekly job warns when the coming year has none listed.
- **(b)** A second source that has them (feriados.io / feriadosapp APIs): third-party, the same
  trust question.
- **Long term:** contribute Chile's election days upstream to vacanza/holidays. The library already
  carries one-off election days for other countries as special holidays. Once a release has them,
  the committed list shrinks to the dates not released yet, and is deleted when it is empty.

### Readers

- **`marketHolidays.ts`:** `isChileHoliday` / `chileHolidayKey` / `isNyseHoliday` read an
  in-memory index of `holidays`, loaded lazily and dropped on a logged change to the table (the
  callers are synchronous and hot: every daily series asks per grid day).
  - Same contracts as today: `chileHolidayKey` throws past `covered_through_year`; the bank-day
    predicates keep reading far-future days as weekdays.
  - `isNyseTradingDay` past NYSE coverage: throw for the calendar, weekday for pricing, like Chile.
- **`usBankCalendar.ts`:** add a name key per rule (`us_mlk_day`, …), exported as
  `usBankHolidayKey(ymd)`.
- **One reader for the calendar surfaces:**
  `holidaysOn(ymd): {calendar: "cl" | "us_nyse" | "us_bank", key}[]` over the person's shown
  calendars, in a fixed calendar order.

### Payloads (breaking: bump `API_VERSION` and both schema versions)

- **Ruler** (`UpcomingTimelineDto`, v16): `holidays: {date, at, calendars: {calendar, key}[]}[]`,
  one entry per day.
- **Calendar page:**
  - `CalendarDayDto.holidays: {calendar, key}[]` (replaces `holiday`);
  - `bank_day` stays Chile's;
  - `holidayEvents` emits one event per calendar per day (`source: holiday_table | us_bank_rules`).

### Client

- **Rail** (`UpcomingRuler.module.css`, `.lanes`): an `::before` layer, `rgb(0 0 0 / 0.35)`, inset 0,
  above the weekend/holiday columns and below the bars (bars get a z-index above it).
  - The holiday column's `background` is the stacked layers of its calendars. One CSS custom
    property per calendar holds the layers, so the page and the rail share them:
    `--holiday-cl`, `--holiday-us-nyse`, `--holiday-us-bank` in `tokens.css`.
  - Title: `date · <name> (<calendar label>)` per calendar.
- **`/calendar`:**
  - The month cell takes the same stacked layers.
  - The day's list has one line per holiday, its kind label naming the calendar
    («Feriado» / «Feriado NYSE» / «Feriado bancario EE.UU.»; keys in `master.json`).
  - A small legend under the grid lists only the person's calendars.
  - The desktop and mobile renderings change together (GUIDELINES «Parallel renderings»).
- **i18n:** new keys for every US holiday name and the calendar labels, es + en; run
  `npm run i18n:generate -w nw-tracker-client`.

### Demo and tests

- **Demo person and Vitest person:** the generator writes `person_holiday_calendars` with all
  three calendars and seeds `holidays` from a committed fixture produced by the same ingest
  script. The fixture is a test/demo input, never read at runtime. The demo runs no ingest.
- **Tests:**
  - the apply (window replace, the change notification, cache drop);
  - the name → key map failing on an unknown name;
  - `holidaysOn` stacking and ordering;
  - ruler and calendar payloads with all three calendars;
  - the throw past coverage.
- **Python:** a test of the script's output shape.

## Waves

1. **Rail tint and marks.** Client only, independent; ships alone.
   - The lanes-area tint (option (b)).
   - **Money in = a ↘ arrow** everywhere. `ArrowDownLeftIcon` → `ArrowDownRightIcon` (the
     movement rows), and a small arrow replaces the rail's ring and `/calendar`'s diamond. A money-in
     event with no amount yet gets a lighter arrow.
   - **Card close = one mark on both calendars:** today the rail uses a diamond and `/calendar` a
     ring. Candidate: a small outlined, landscape card (about 9×6) with a stripe across it, so it
     can't be mistaken for `/calendar`'s filled range bar or the rail's upright payment bars. Mock it
     up before building.
2. **Storage + seeding + readers:**
   - migration, hook from today's lists, the in-memory index, cache registration;
   - delete `chileHolidays.json`, `CHILE_HOLIDAYS_PATH` and `NYSE_CLOSED_YMD`;
   - no visible change.
3. **Ingest kind + Python script + weekly step + election list:** first home-server run reviewed
   against the expected differences (2026-06-21, every Dec 31, NYSE 2025-01-09).
4. **US calendars on the surfaces:**
   - `usBankHolidayKey`, person calendars, `holidaysOn`;
   - DTO changes and the `API_VERSION` bump;
   - rail and `/calendar` styling, legend, i18n;
   - demo generator.

## Open questions

- Election days: (a) committed list or (b) a third-party API? Either way, the upstream PR.
- Dec 31: the plan treats it as a non-bank day everywhere, which is the law again since Ley 21.791.
  Is any pipeline known to post on Dec 31 (a card feed, a broker), so that a bank-day predicate
  changing there breaks something?
- Library window: current year − 1 through + 3, or further back for history (NYSE back to the
  portfolio start would let `isNyseTradingDay` stop treating pre-2024 days as all-sessions)?

## Later

- LSE (`LSE_CLOSED_YMD`) from the library (`financial_holidays("XLON")` if it lists it) under the
  same kind.
