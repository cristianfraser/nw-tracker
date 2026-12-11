# Ingest diagnostics, the Santander card step and single-unit runs — plan

Status: §3a–3c are built for the recorder's scrapers (`ingest/src/trace.ts`, `capture.ts`; 84cbf218e, 71a64a30b) and
only Santander had a trace folder on the home server on 2026-12-11; §5 is built the same day except the page reads of
Lider, AFP UNO, AFC and MetLife, which wait for a saved page of each (5.5 step 4; Lider's list its figures as
`no_selector`). None of the new wiring had run against a live site when written. Written as a plan on 2026-12-03. The dated incident that started it (card endings, merchants,
amounts) is in the untracked `cfraser/PARSERS-history.md`, «Short Santander listing annulled five purchases
(2026-12-03)»; this file uses stand-ins (·0001 the active card, ·0002 the dormant one).

Four parts, in the order they should land:

1. A short listing must not annul purchases.
2. The Santander card step: judge what was read per card and currency.
3. Error context and traces for every scraper.
4. Activity: list the units and atoms with their last run, and run one unit by hand.
5. Forensics for every browser fetcher: what a failed run saves, and the page read beside the API answer.

## 0. What happened (summary)

- **A short listing.** One hourly read got every movements call answered `00`, yet the bank listed fewer rows
  than an hour before, in both currencies. The import found five lines unpaired and annulled them (`feed_drop`).
  The same session's bank cupo still counted them, so the cupo check raised «Bank balance differs from the app»
  for both currencies; each gap equals the sum of the annulled lines of that currency but one (which looks like
  a real drop).
- **The rows came back reposted**, not as they were: two a day later, one under its full name where the
  annulment holds the 15-character cut. Pass 4b of the listing planner pairs a row with a standing annulment
  within ±4 days, same money, `merchantsSame` (which accepts the cut), so the next good read should settle them
  (`settleRelistedAnnulments`). Verify after that read; repair by hand only what stays standing. If this
  repost-after-a-gap is how the bank moves pending rows, it can recur.
- **Then queue errors.** The next two reads failed on `consultaUltimosMovimientos` code 16 `MQRC_Q_FULL` (a full
  queue in the bank's backend). From the call order, most likely the active card's dollar call, made by the page
  itself after the swipe; the page drew no currency tabs. No file was written, so the annulments still stand.
- **Then login bounces.** A manual nightly bounced back to the login page twice; hourly polls did the same three
  times that day.
- **Earlier failures behind the open «Daily poll failed»:** an inbox pipeline failure; a Santander `page.goto`
  timeout and an AFP UNO `waitForResponse` timeout in the same minute (a network blip?); a rerun's AFP UNO
  refused by the 30-minute run guard — check whether that rerun was manual (a manual run passes
  `--min-interval=0`); a cupo check failing because Lider's `consultasaldos` was not answered.

The balance notices come from the short listing, not from the queue errors (they predate them).

## 1. A short listing must not annul (server, `feed_drop`)

SALDO INICIAL proves which close a listing belongs to, not that every later row is in it. Here the same
session's cupo contradicted the listing and the import annulled anyway.

**Before building:** read the feed mirror's proofs (`cardUnbilledMovementsApply.ts` ~340–430, `ccFeedMirror.ts`,
`ccAnnulmentWriters.ts`) and `planCupoGap` (the `cupo_gap` basis may have the same exposure); check which deploy
put listing annulments live.

- **Rule:** a `feed_drop` annulment needs the session's bank cupo to agree with it. Per currency, annul only when
  the app's owed with the annulments applied equals the same session's bank cupo (`cc_bank_cupo_captures` of the
  same file). Otherwise annul nothing in that currency and report «listing short: N unpaired lines the bank's
  cupo still counts» as a **notice**, not a failure: the app side is right (the bank still counts the lines), so
  failing would badge every time the bank reposts rows.
- No bank cupo in the session: today's behaviour, reported.
- Mixed case: one real drop and several false ones in one listing. The rule above annuls none of them (the
  totals do not agree); the real drop is then annulled by a later read or the `cupo_gap` proof. Test it.
- Tests (synthetic): rows the summary still counts → no annulment, a notice; a row the summary also dropped →
  annulled; the mixed case.

## 2. The Santander card step (`ingest/src/santander/cards.ts`)

Today `fetchCardMovements` records every movements call, the page's own repeats included, and `assertApiOk`
throws on the first one that is not `00`, before repeats are merged. `visited()` keys on the card only, so a card
whose second currency was never read counts as visited.

1. **Judge per (card, currency).** Keep the newest call per pair; a pair is read when its newest call answered
   `00`. Completeness is per pair, and tells apart «skipped: the bank says zero» from «failed to read».
2. **Retry a failed pair once by reopening the view** (route, swipe to the card, pick the currency), not by
   clicking a tab: the page can draw no tabs after the failed call. A second failure fails the step. «Newest
   call wins» alone would not have helped here (no later good call existed); it is hardening.
3. **Skip the dormant card's second tab when the bank says it owes nothing** (`MONTOUTILIZADO` zero in both
   currencies, from the login's `cruceProductosOnline`). The view opens on that card by itself, so its first call
   stays; the saving is one call. **Before building:** prove with a server test that a (card, currency) absent
   from the feed is «not read», never «read and empty» (`cardUnbilledMovementsApply.ts` ~417 judges an unproved
   currency by the bank's cupo) — no line annulled or removed for an absent pair.
4. **Name the call in the error**: account last four and currency from the call's own request body
   (`Entrada.Cuenta`, `Entrada.Moneda`), plus the step context of part 3.
5. **Login double bounce: out of scope here**, its own item. The first bounce is already retried in a fresh
   browser; a second fails the step. Read the bounced sessions' traces (part 3) once they exist before changing
   anything.

Not doing: opening the view on the active card from the home page's «ver detalles» link (unreliable in Firefox;
saves one call).

## 3. Error context and traces for every scraper

### 3a. Dump the calls on failure (cheapest, first)

The recorder (`ingest/src/capture.ts`; Santander, AFP UNO, AFC, MetLife, Racional) holds every API call of the
run in memory. On any step failure, write those calls (request and response bodies, status, time, redacted as
today) beside the screenshot in `cfraser/scraper-diagnostics/`. That alone names the failing call.

### 3b. Step context

- One helper in ingest: a stack of frames (`{card: "·0001", currency: "USD", slide: 2}`) held on the session /
  recorder and passed explicitly — not AsyncLocalStorage, which the session keep-alive timer would inherit.
- Each scraper's step boundary (Santander's `step()` in `santander/run.ts`; the AFP UNO, AFC, Buk, MetLife,
  ClaveÚnica runners) appends the context to the error message, the diagnostics `.txt` and the step's
  `problems`. Scrapers push frames where they loop (cards and tabs; documents).
- An API error describes itself from the call (2.4): the failing call may be one the page made.
- Account numbers print as their last four only.

### 3c. Always-on traces

- **Per run**, under `cfraser/<site>-traces/<stamp>/`: every recorded call with its step; each frame's HTML at the
  end of each step and on failure (Santander's login is an iframe, its pages carry two `<body>`); the failure
  screenshot; a run summary pointing at the files. Gzipped.
- **Redaction:** the password redaction as today; bearer-token-shaped strings masked (the gateway has quoted the
  token in a STATUS 101 answer); `<script>` contents and password-field values dropped from the HTML. Request
  headers are not recorded (no cookies, no tokens).
- **Never committed:** the writer builds its folder from the `cfraser/` root (`resolveCaptureDir`) and refuses any
  other path; `cfraser/` is ignored whole (`.gitignore`, checked with `git check-ignore`). A trace never becomes a
  test fixture as it is: a fixture made from one is rebuilt with synthetic values (the repo is public). Trace
  folders stay out of the second backup copy (`DB_BACKUP_DIR`).
- **Retention:** successful runs 7 days, failed runs 60, pruned at each run's start (~100–200 MB).
- `--capture` keeps only what a supervised tour adds (screenshots of every page, pages outside the steps).
- **Order:** Santander; then AFP UNO, AFC, MetLife, Racional; Buk and ClaveÚnica after they adopt the recorder;
  the Lider Python scraper (Scrapling, its own `--capture`) last, separately.

## 4. Activity: units and atoms, last run, run one unit

Vocabulary: an **atom** is one step (`ingest/src/runner/atoms.ts`, ~40); a **molecule** a small chain of atoms both
polls share (`molecules.ts`); a **unit** what a poll declares — a short chain with its gates and waits
(`server/contracts/src/runUnits.ts`: 20 daily, 12 hourly). Most molecules sit inside one unit.

### Delivers / defers

- **Delivers:** every unit of both polls listed with its atoms; for each, last run, last success, outcome and
  duration; any unit runnable by hand.
- **Defers:** running a single atom (asked for). Only atoms that read what is already staged (imports, server
  tasks) are candidates; a session atom alone stages files nothing imports. Revisit after units ship.

### Catalog (server-built)

- The atom descriptors (id, poll, form labels, unit) move into the contracts beside `runUnits.ts`, so the server
  maps stored step labels to atoms.
- `GET /api/import-sync/ingest-catalog`: per poll, per unit, its atoms; each with last run (run id, kind, when,
  outcome, seconds) and last success, from `ingest_runs.units_json` / `steps_json` (units since migration 412;
  older runs by step label only).

### Running one unit

- New job kind `ingest.unit` (same `INGEST_SERVICE_RESOURCE`, never beside a poll); payload
  `{poll, unit, manual: true}`; the feeder's run request gets a unit kind; recorded as `ingest_runs` kind `unit`,
  apart from the polls, so it never feeds `hourlyFailureBadges` or «the previous poll».
- **Runner refactor:** `dailyPoll.ts` / `hourlyPoll.ts` declare units as inline closures. Each unit's body moves
  into a registry keyed by (poll, unit), taking its gate inputs as arguments. A solo run calls one body with
  explicit inputs: «the units it waits for did not run» (the inbox reads whatever is staged).
- **Lanes and shape:** `LanePlan.unit` throws when the waits differ from the table, and `ingestRunShapeProblem`
  refuses unknown waits. A solo run declares a one-unit shape with no waits through a dedicated `LanePlan` mode
  (the table check skipped for that mode only), so the pipeline pane draws it like any run.
- **Server extras:** the manual rule (`runRequestExtras` with `manual: true`). Latches always stand.
- **Recording:** a unit run's report is its own message on its job: a keyless notification when it failed, a log
  when it passed. It never resolves or raises `ingest:hourly` / `ingest:nightly`, except as open question 1 says.
- **UI:** the catalog with a «Run» per unit, hidden on the demo (read-only); a running unit shows in the pipeline
  pane (`IngestRunPipelinePane`).

## 5. Forensics for every browser fetcher (2026-12-11)

**Goal:** after a failed run, the files on disk say why it failed, without waiting for the next live run. This is
reading what happened, not running the page again: the saved HTML keeps no scripts, and nothing replays a session.

### 5.0 What started it

- **Lider, 2026-12-11.** From 08:30 Chile every hourly session logged in, read its lists and got no
  `consultasaldos` answer on the dashboard, twice per session. The fetcher keeps only JSON answers from the bank's
  API host, in memory, and saves nothing when a balance is missing, so three cases read the same: the dashboard
  never asked, it asked and got an error page, or the request failed. Nor could anyone say whether the dashboard
  still showed the balance.
- **Santander, same day.** The login bounced back to the login page on most hourly polls. Its trace holds the
  login frame's HTML and a screenshot, but no record of the requests the login made.

### 5.1 Where each fetcher stands

| Fetcher | Per-run trace (HTML at each step end, recorded calls) | Saved on failure |
|---|---|---|
| Santander | yes (`cfraser/santander-traces/`) | screenshot, controls and page text |
| Racional | wired (the recorder), no folder on the server yet | — |
| MetLife, AFP UNO, AFC | recorder only in the supervised `--capture` | screenshot and text on some steps |
| Buk, ClaveÚnica, Santander promos | none | little or nothing |
| Lider (Python, Scrapling) | none | screenshot and text on a login error; the request log and the dashboard's text, HTML and screenshot on a missing balance (added 2026-12-11) |

Gaps in what the recorder keeps, for every site:

- Only responses are heard (`page.on("response")`): a request that failed or never got an answer leaves no trace.
- With a host filter (Santander) nothing outside the API hosts is noted, so a call that moved to another host
  disappears instead of showing up.
- A non-JSON answer is kept by status only, without its content type.
- Console errors and page errors are not kept.

### 5.2 The network log (every fetcher)

- **One line per request event**, in order, for the whole session: time, step, event (`request` | `response` |
  `failed`), method, host and path (no query string), resource type, status, content type, failure text. Written as
  `network.jsonl.gz` in the run's trace folder.
- **Every host**, third-party noise aside (`NOISE_PATTERNS`): a call that moved hosts is then visible. Bodies stay
  as today — only for the hosts the recorder records, redacted as today.
- **Never kept:** request headers, query strings, request bodies outside the recorded hosts. A login endpoint's
  request body is dropped whole, not masked.
- **Console and page errors** go to `console.jsonl.gz` (text and source URL only).
- The run summary lists the endpoints seen and, for a step that failed waiting for an answer, what happened to
  that endpoint's requests.

### 5.3 The page read beside the API answer

Where a fetcher takes a figure from an API answer and the page prints the same figure, the fetcher also reads it
from the page, as evidence only.

- **It is never the data.** Nothing is sent to the server from it and no check is satisfied by it; a missing API
  answer fails or withholds exactly as today (GUIDELINES «no fallbacks»).
- **Recorded in the summary and the trace** per figure: `{figure, api: value | missing, page: value | not_found |
  unreadable}`, the page value as printed and as parsed. A selector that finds nothing is `not_found`, never an
  error: the read must not fail a run.
- **What it tells:** API missing and page shows the figure → the site changed its call (or we miss it), read the
  network log for the new one; both missing → the site itself is not serving it; both present and different →
  reported in the run's notices.
- **First figures:** Lider's «cupo utilizado» and «cupo disponible» on the dashboard (`consultasaldos`);
  Santander's account balances and card cupos on the home page (`cruceProductosOnline`); AFP UNO's and the AFC's
  home balance; MetLife's credit balance. Each selector is written from a saved page, never guessed.
- **A later decision, not part of this plan:** letting a page figure stand in for a missing answer. It would need
  the reading's source stored with it and an exact parse or a failure, and it is decided per site once the traces
  show the case happening.

### 5.4 Every fetcher gets the trace

- The always-on trace (§3c) moves from the recorder's capture mode into the scheduled reads of AFP UNO, AFC and
  MetLife, then Buk, ClaveÚnica and the promos read. Same folder layout, same retention.
- **Lider:** the Python fetcher writes the same layout under `cfraser/lider-traces/<stamp>/` (frame HTML at
  each stage with scripts and password values dropped, the calls it keeps, the network log, a summary, the failed
  mark) and prunes by the same rule. The 2026-12-11 diagnostics for a missing balance become part of it.
- **A step that ends without something it expected** (a balance, a list, a download) saves its page like a failed
  step even when the run goes on.
- The run report's failed step names its trace folder, so the Activity notice points at it.
- The folders are sanitized-by-rule, not reviewed: they hold real bank data and stay under `cfraser/` (§3c).

### 5.5 Order

1. The network log and console log in the recorder (5.2): Santander has it the same day.
2. Lider's trace folder (5.4) and its dashboard page read (5.3).
3. Traces in the scheduled AFP UNO, AFC and MetLife reads; then Buk, ClaveÚnica, promos.
4. The page reads for Santander, AFP UNO, AFC and MetLife, each after a saved page shows where the figure is.

Done when: for the two 2026-12-11 failures, a new occurrence can be explained from its folder alone — which
requests the Lider dashboard made and whether it showed the balance; which requests the Santander login made
before it bounced.

## Open questions (the user's to decide)

1. Does a green unit run resolve the open «Daily poll failed»? Proposal: only when every step that failed in that
   nightly has since passed in a unit run; otherwise the next clean nightly resolves it.
2. Units the server runs only when due (AFP UNO, AFC, payslips, MetLife): does «Run» force the read, or follow the
   server's «not due»? Proposal: force it, latches standing.
3. Where on Activity: a new section, or under «Consultas diarias y horarias».
4. Retention once every fetcher traces every run and the network log is added: keep 7 days for successful runs and
   60 for failed ones, or shorten the successful ones? Proposal: keep both; measure the folders after a week.

## Decided

- The nightly keeps its full Santander read: a matching balance does not prove the lines match (a reworded
  merchant, a re-dated line, a charge and its refund).
- No home-page deep link to a card's movements.
- Traces live only under `cfraser/`, never committed, never fixtures as they are.
- Forensics, not replay: saved pages are read, never run again (2026-12-11).
- A figure read from the page is evidence beside the API answer, never the data (2026-12-11).
