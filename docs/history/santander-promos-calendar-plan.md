# Santander «cuotas sin interés en todo» on the calendar

Status: **built and committed** (P1–P3: 5e734cf05, 2026-12-03; the once-a-day read and its quiet failure: a1da9385c, 2026-12-15). The current rule is `.claude/rules/ingest-sources.md` «`card.promotions`». Open: whether the home-server dry run against the bank was done (not recorded here). Owner decisions are in §5.
Scope: only the «N cuotas sin interés en todo» promo. No merchant promos, no exclusions.

## 1. What exists today

- **The watcher in `crfrsr-cronjobs`** (`jobs/santander/`, launchd 08/11/14/17/20 h) reads, in
  real Chrome (Akamai answers 403 to plain HTTP), the promo's own page
  `banco.santander.cl/personas/tarjetas/promociones/todo-en-cuotas-sin-interes` (`PROMO_URL`),
  plus two discovery pages whose cuotas cards it follows, and writes one all-day ranged event to
  Calendar.app through osascript. State is a JSON file keyed by end date.
- **Every real promo came from `PROMO_URL`.** Its state holds five promos: four on `PROMO_URL`
  (2026-08 → 08-31, 10-05 → 10-07, 10-05 → 10-11, 11-27 → 12-31) and one misfire, the
  contribuciones page (11-01 → 11-30), which its wording rule took for the promo. The discovery
  pages never found a «todo» promo anywhere else.
- **Its run history** (`data/santander/runs.jsonl`, 333 runs):
  - between promos the page lingers with the ended promo («hasta el 11 de octubre», six weeks) or
    names no promo: both are clean «no promo» reads;
  - promos are extended in place: 10-05 → 07 became 10-05 → 11 on the same URL;
  - about 5 failures in ~500 runs: Chrome launch timeouts, page timeouts, no network; never Akamai.
- **The app's calendar** (`docs/calendar-plan.md`): events derived at request time by
  `server/src/calendar/calendarEvents.ts`, served by `GET /api/calendar` (`dto/calendar.ts`, v8)
  and, for the dashboard tile «Calendario», by `upcoming_payments` (v12,
  `UpcomingPaymentsPanel.tsx`). Every event has one `date` and is bucketed on it; the only range is
  a delivery's `detail.date_to`, shown on its first day. Past months are not served yet (C6b).
- **Ingest** has no public-page scraper. Chrome is launched by `ingest/src/browser.ts`
  (`launchBrowser`: real Chrome, off-screen window — Santander's edge blocks headless). Browser
  steps take an exclusive resource (`santander-session`, `lider-session`, `portal:<name>`), all
  sharing one lock unless parallel bank sessions are on (`runner/lanes.ts`).

## 2. Ingest: `fetch:santander-promos`

- New step `ingest/src/santanderPromos/` (main + reader + parser), an atom in `runner/atoms.ts`
  with resource **`portal:santander-promos`**, and a unit in the **hourly** poll (`hourlyPoll.ts`,
  `HOURLY_POLL_UNITS`), declared last and **waiting for the `santander` and `lider-fetch` units**:
  its Chrome never launches beside a bank session's. (Built first as a lock-only wait; with
  parallel bank sessions on, each session has its own lock and the portal's is a third, so on
  2026-12 the three Chromes launched in the same second and, on a throttled machine, all timed
  out launching.) `fetchMain.ts` exits 143 on SIGTERM (as the AFC's), so a timed-out step's
  Chrome is closed by Playwright's exit handler. Manual `npm run fetch:santander-promos [-- --dry-run]`.
- **Cadence: once a day, server-decided** (§7 «Akamai» came true in cost if not in push-back:
  Dec 10–14 it read the same promo in 122 of 122 hourly runs, one Chrome launch each, 33 s
  median). `decideSantanderPromosRead` (`server/src/ingestRunPolicy.ts`, pure) asks for the read
  in the run request (`santander_promos_fetch`; else `santander_promos_skip`, shown as the unit's
  skip): the first hourly poll from 07:00 Chile when no clean read is from today; the first poll
  after the latest stored `valid_until` (whatever the hour: a next promo may have started); not
  within 170 min of a failed read; always for a manual run or the unit run by hand. Inputs
  (`server/src/cardPromotions/santanderPromosReadInputs.ts`): the newest clean and failed
  «Santander promotions» steps of the recorded non-dry runs (30 days back) and
  `MAX(card_promotions.valid_until)` — no migration. About 1 launch a day instead of 24.
- Browser: `launchBrowser` with its own profile (`cfraser/.santander-promos-profile`), never the
  logged-in session's; images, media and fonts blocked; a short random dwell.
- **Reads `PROMO_URL` only.** No discovery pages: they found nothing in four months but the
  contribuciones misfire. (The watcher keeps its discovery while it runs alongside.)
- **Parser** (port of `jobs/santander/parse.ts`, pure): the page is the promo when it names
  «N cuotas sin interés» (the address already says «en todo»); yields `{ title, installments,
  valid_from | null, valid_until, raw_text }`.
  - A page with no promo, or a promo already ended, is a clean empty read.
  - A bot wall (the watcher's check: < 500 chars of text, or no «santander»), or a promo with no
    date the parser reads, throws.
  - **Year inference changes**: a yearless date takes the year that puts it nearest the read day
    (± 6 months), never «next year once 45 days past» — on a page that lingers for weeks the old
    rule turns «hasta el 11 de octubre» into a year-long phantom promo. Beyond that, the apply
    keeps the stored dates when the same text is read again.
  - Fixtures: the watcher's wordings as text cases (both date shapes, a missing year around New
    Year, «setiembre», number words) and one synthetic page; no saved bank HTML in the repo.
- **Failures are logged, never badged** (owner). The step still fails and the hourly poll records
  the failure in its run log and on the Activity page, but it raises no notification: the atom
  declares its failure quiet (a new atom field, e.g. `failure: "log"`), and `hourlyFailureBadges`
  (`dailyRunLog.ts`) ignores quiet steps when deciding whether a failed poll badges — a poll whose
  only failed steps are quiet is recorded as a keyless `log`, and does not count as starting an
  outage. Today any newly failing step badges, so this is a small change to that rule. Also:
  - the reader **retries once** on a launch or navigation error (an infrastructure retry);
  - a bot wall or an unreadable date never retries and fails (a real change at the bank).
- Payload: new kind **`card.promotions`** (`server/contracts/src/kinds/cardPromotions.ts`,
  `ref: "read"`): `{ issuer: "santander", read_at, promo: {...} | null }`.

## 3. Server: storage

- Migration: **`card_promotions`** — `id`, `issuer`, `source_url`, `title`, `installments`,
  `valid_from` (nullable: the page stated only its end), `valid_until`, `raw_text`,
  `first_seen_at`, `last_seen_at`. Unique (`issuer`, `source_url`, `valid_until`).
- Apply: insert, or bump `last_seen_at`; nothing is deleted when a read misses it.
- A promo whose `valid_from` is unstated starts on its `first_seen_at` Chile day when shown,
  computed at read, never stored as printed.
- **Extensions**: rows of one `source_url` whose ranges overlap are one promo; the calendar shows
  the row seen last (the 10-05 → 07 / → 11 case is a test).
- The table joins the change log (`cacheRegistry.ts`), so the calendar and the page bundle
  rebuild after a read that changes something.

## 4. Calendar: ranges

- **Selection by overlap**: a ranged event belongs to every month it overlaps, so the live promo
  (2026-11-27 → 12-31) shows in December though it starts in a month the calendar does not serve.
- **Event model** (`dto/calendar.ts`): `CalendarEventDto` gets top-level `date_to` (= `date` for a
  one-day event) and `ongoing` (started before today, still valid), server-set. `date` stays the
  true first day, never clipped; clipping is a display field of the views below. New kind
  `promotion`: direction `none`, `amount` null, never in totals, `route_path` the bank page (new
  tab). The delivery moves from `detail.date_to` to the top-level field — a breaking field change:
  bump `API_VERSION` and the `calendar` and `upcoming_payments` schema versions in the same commit.
- **`/calendar` page**: ranges are not bucketed into a day's `events`. The month carries them once
  (`CalendarMonthDto.ranges`, each with `shown_from` / `shown_to` clipped to the month), and each
  day carries the keys of the ranges covering it (`CalendarDayDto.range_keys`), all built by the
  server. The grid draws a band per key; the day list names a range on its first shown day, its
  last day and today.
- **Dashboard tile, direction C** (`docs/mockups/calendar-ranges/c-timeline-ruler.html`): a
  two-month ruler above the month lists, built by the server as a `timeline` block in
  `upcoming_payments`:
  - the ruler's days (first, last, today, month starts, weekends);
  - **ticks**: date, kind (payment, incoming, close, delivery), height ratio from that day's
    payments in the unit, the list rows each stands for;
  - **lanes**: each range's key, name, start and end clipped to the ruler, `clipped_start` for an
    ongoing one, its end text parts («hasta 12-31 · quedan 28 d»), ongoing or future. Lane packing,
    tick heights and clipping are server-side; the client only draws. More than three ranges:
    three lanes and «+N más» linking to `/calendar`.
  - **No ranges** (most weeks: no promo for most of September and from mid-October to late
    November): the ruler stays with its ticks only and no lane rows.
  - The month lists drop promotion rows. **Deliveries keep their list row** with today's treatment
    (breathing dot, late in red, a late one on today); a delivery window longer than one day also
    gets a lane while it is not late.
  - Hover links a tick and its rows; on a phone both months are squeezed (≈ 5,5 px a day) and
    labels clip inside the tile (the mockup's delivery label overflows: fix in the build).
- i18n keys in `master.json` (es + en): the kind, «hasta», «quedan N d», «+N más».

## 5. Decisions (owner, 2026-12-03)

- Only the «todo» promo; no merchant promos, no exclusions, for now.
- Runs alongside the cronjobs watcher; that job is retired later, by hand.
- Hourly run; no notification for a promo: the calendar is the surface.
- `/calendar`: a range on each day it covers. Dashboard: direction C (timeline ruler).
- No backfill of the watcher's history.
- A calendar event only: no link to a card, no hint in «Upcoming».
- An ended promo stays as a past event in the month in progress, like a paid payment.
- A failed read is logged as an error on the run, never a notification (§2).
- With no promo, the ruler keeps showing its payment ticks.
- The demo generator (`generate-demo-data.ts`, also the Vitest person) writes one synthetic
  ongoing promo, so the hosted demo and the tests show the ruler with a lane.

## 6. Phases

1. **P1 — read and store**: parser + reader + step + kind + `card_promotions` + apply; hourly
   unit; the quiet-failure atom field. Check: `--dry-run` on the home server (off-screen Chrome against Akamai), then a real run;
   the stored promo matches the watcher's for 2026-11-27 → 12-31.
2. **P2 — ranges on the calendar**: `date_to` / `ongoing`, selection by overlap, delivery moved,
   `promotion` events (ended ones stay in the month in progress), `/calendar` bands; version
   bumps; the demo promo.
3. **P3 — dashboard ruler (C)**: the `timeline` block and the tile.
4. **Later**: retire the cronjobs job; merchant promos, exclusions or Lider BCI promos if wanted.

Docs updated with the build: `.claude/rules/ingest-sources.md` (the kind and step),
`docs/calendar-plan.md` (ranges), `.claude/rules/client-ui.md` if the tile rule changes.

## 7. Risks

- **Akamai**: an off-screen real Chrome from the home server is untested on this page, and an
  hourly read was about five times the watcher's traffic. Gated since 2026-12 (§2 «Cadence»):
  one clean read a day.
- **The promo moves to another address**: the app would read «no promo» and miss it. While the
  watcher runs alongside, its discovery still notices; before retiring it, decide whether the app
  needs discovery back.
- **Wording drift** on the page fails the step loudly (wanted).
- Public repo: fixtures are synthetic; no bank HTML, no personal data.
