# Ingest schedule plan: a mail run, one poll with a profile, the daily at 22:30

Status (2026-12-20): waves 1–3 are **built** and on `main` (9ad4235b8, 0537644b6, 9cc9e2645: the mail poll, one sources
poll with a profile, the daily at 22:30; «Built» below); wave 4 is decided against for now and the
end state stays a direction. Follows docs/ingest-polls-plan.md (atoms,
molecules, lanes: done). Waves are ordered by value per effort; each one ships and deploys on its own.
The sections below keep the original proposal; «Built» says where the build departs from it.

## Why

- **Mail waits up to an hour, though Gmail does not need to.** The hourly poll exists so the bank
  and broker sites (Santander, Lider BCI, Racional, Fintual, the portals) are not read too often.
  Gmail has no such limit when it is read well, yet every mail source rides the hourly: a
  store's order mail reaches the calendar up to an hour after it was sent.
- **Mail is read badly.** Each mail step is its own process with its own Gmail login and its own
  `FROM` search: about 12 logins and 12 searches per hourly poll (6–14 s each on the home server,
  last 3 days). At a 5-minute cadence that would be ~3 500 logins a day, which risks Gmail's
  temporary lockouts. Polled often, mail must be one connection.
- **Two polls are two hand-written graphs of the same units.** `hourlyPoll.ts` and `dailyPoll.ts`
  both declare mail, Santander, Lider, inbox, transfers, bills, MetLife, shipments, Apple, broker and
  Racional; they differ in the Santander mode (full session vs balance poll), in the gates
  (the hourly imports only what a fetch staged this hour, the daily unconditionally) and in a
  daily-only tail (AFP UNO, AFC, payslips, holidays, statement JSON, ledger integrity, both backups).
- **Two slot grids need rules to keep apart.** 22:00 sits off the :30 grid, so the policy carries a
  45-minute balance-poll clearance before it (`BALANCE_POLL_NIGHTLY_CLEARANCE_MINUTES`: the 21:30
  hourly never reads Santander), a 60-minute repeat window after it
  (`DAILY_RUN_REPEAT_WINDOW_MINUTES`), and a 22:30 hourly right after the nightly.
- **The server already decides per read.** `ingestRunPolicy.ts` has a decide function per read —
  balance poll, Lider, promotions, AFP UNO, AFC, payslips, MetLife — each answering
  `{request}` or `{skip}`. Only the two graphs are hardcoded: the per-task structure is half built.

Measured (home server, `ingest_runs`, last 7 days): hourly 184 runs, avg 150 s, max 1231 s;
nightly 8 runs, avg 382 s, max 673 s. Hourly step averages (3 days): Lider fetch 75 s, Santander
balance poll 67 s, inbox 14 s, utility bill mails 14 s (max 390), Fintual wallet 14 s, shipment
check 10 s, boletas 10 s, Apple 8.5 s, Lider statement 7.6 s, Fintual docs 7.5 s, Santander docs
7.1 s, transfer mails 7 s, broker mail 6.3 s, MetLife receipts 5.8 s.

## Built: the mail poll, one sources poll, the 22:30 slot

On branch `ingest-schedule`. Rules in `.claude/rules/ingest-protocol.md` («Run protocol») and
`ingest-sources.md` («Mail poll»); what departs from the proposal below:

- **The probe is an accelerator, with a floor.** Every mail command is due on new matching mail
  *or* when its last good mail-poll run is 60 min old (`MAIL_ATOM_FLOOR_MINUTES`); a probe that
  misses a mail costs at most the old hourly cadence, so no mail depends on the probe being right.
  State: `cfraser/mail-cursor/probe.json` (the probe's UID cursor, matches, last good run per
  command), not the proposed `all-mail.json` STATUS check.
- **The probe runs in a child process** (`ingest/src/mailPoll/probeChild.ts`, 75 s limit): Gmail
  socket failures and hangs stay out of the ingest service. The server asks every 2 min (a
  constant, `MAIL_PROBE_INTERVAL_MS`; no env interval) through the feeder's `POST /mail/due`
  (409 while a mail run runs, 502 when the probe fails); one connection per probe.
- **The commands keep their own fetches.** The router replaces only the *decision*: there is no
  single `mail:poll` command; a run executes the due commands (the others are skipped, «no new
  mail from its senders») with the fetch each had. The Gmail logins per hour are the probes
  (≤ 30) plus the due commands' own.
- **Recording.** The probe sits outside the job queue and writes no row when nothing is due, so no
  quiet-run counter or pruning of `mail` rows was needed; a run exists only when a command ran.
  It records like the hourly (`FREQUENT_POLL_RECORDING`, `ingest:mail`, `ingest-unit:mail:<unit>`,
  the same `hourlyFailureBadges` rule rather than a 10-minute rule). Job `ingest.mail`: priority
  30, no `stale_after`, overdue after 30 min, waiting after 2 h; triage `RECENT_RUN_MS` for mail
  2 h. `ingest:mail` is not on the push allow list.
- **Units.** `MAIL_POLL_UNITS`; what left the hourly is `HOURLY_UNITS_MOVED_TO_MAIL` (`mail`,
  `metlife-receipts`, `racional`). Migration 462 rebuilds `ingest_runs` for the `mail` kind,
  resolves the open `ingest-unit:hourly:{mail,metlife-receipts,racional}` conditions (they come
  back under `mail` if still failing) and supersedes queued unit jobs naming those units. The
  hourly keeps the bank and card site reads, the settles, carrier tracking, the wallet and the
  promotions; the daily still runs everything.
- **The daily at 22:30 is one constant**, `DAILY_SLOT_HOUR_CHILE` (`ingestRunPolicy.ts`): the
  hourly grid skips that slot, so any :30 slot works. Kept from before: the 60-minute repeat
  window and the 45-minute balance-poll clearance (now counted to 22:30; the 21:30 poll is 60 min
  away, so it only guards a late or manual run). Wave 3's deletions wait for wave 2.
- **The demo's generated history** draws a mail run 20 min before the :30 poll of an hour in
  which a document's mail landed, and no hourly in the daily slot.
- **Answers to the open questions:** interval 2 min; a mail run does not push.
- **One sources poll with a profile (wave 2).** `ingest/src/runner/sourcesPoll.ts`
  (`runSourcesPoll`) replaces `dailyPoll.ts` and `hourlyPoll.ts`; the profile is the run kind's
  (`sourcesPollProfile`: `nightly` → `full`, `hourly` → `regular`), so no wire field and no queued
  job changes. One unit table, `SOURCES_POLL_UNITS` (contracts): each unit names the profiles it
  runs in and its waits in each; `DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS` are that table's views,
  which the server keeps reading. Units in both profiles are one declaration (`lider-fetch`,
  `lider-import`, `transfers`, `utility-bills`, `shipments`) whose body reads the profile.
  Departures from the proposal: **no unit id changed** (the shared ids already named the same
  thing; the ids that differ — `santander-session` / `santander`, `inbox` / `imports`, `metlife` /
  `metlife-read` — hold different steps), so no migration and no condition re-keying; **the gates
  stay explicit** (the grocery count, `differs` against a Lider read choosing the cupo check's form,
  contribuciones only when Lider wrote rows, the solo overrides and the dry forms do not derive
  from `needs` / `provides`); the two profiles keep their different Santander import order on
  purpose. Proof: `sourcesPoll.matrix.test.ts` records both profiles over ~120 scenarios (requests,
  step results, vetoes, dry, manual, lanes on and off, every unit alone) as file snapshots, taken
  from the old runners first; the new runner reproduces the regular profile byte for byte, and the
  full one but for `shipments` now declared after `utility-bills` (one table order for both; the
  unit waits for nothing) and the result's `activity: false`, which the feeder used to add.
- **Named «Sources poll»** in what a person reads: «Sources poll» (the regular profile) and
  «Sources poll (full)» (the daily slot) in the UI (es «Consulta de fuentes», «Consulta de fuentes
  (completa)»), the run messages and the unit-failure notifications. Stored names are unchanged:
  run kinds `hourly` / `nightly`, job kinds, condition keys (`ingest:nightly` stays on the push
  allow list), step labels and the log files.
- **Wave 3's guards are kept.** The 45-minute balance-poll clearance still holds back a 21:30
  poll that starts late (held by a wake or a deploy) from logging in to Santander minutes before
  the full session, and the 60-minute repeat window a second full run right behind one started by
  hand; deleting them was only safe if slots always start on time. The window gates only the full
  run: the 23:30 poll after a full run that ended at 22:40 still runs (`ingestRunPolicy.test.ts`,
  with the late-poll clearance cases).
- **Not built:** wave 4 (see its section: the service runs one job at a time, so a maintenance
  slot would still queue behind a hung daily; it only helps when a unit throws before the close),
  the registry end state.

## Wave 1 — the mail run (the original proposal; see «Built»)

### 1a. One mail process, one connection

A single command (`mail:poll`, `ingest/src/email/mailPoll.ts`) replaces the separate mail fetch
processes inside a run:

- **Probe first.** `STATUS "[Gmail]/All Mail" (UIDNEXT UIDVALIDITY)` on one connection; when
  UIDNEXT and UIDVALIDITY equal the stored ones (`cfraser/mail-cursor/all-mail.json`), the run ends
  «no new mail» with no step started. About a second; this is what makes a short cadence cheap.
- **One search.** `UID <recheck_from + 1>:*` with the `SINCE` margin the stream cursors already use
  (`mailCursor.ts`: recheck one run back, `seen` set, the DST-safe `SINCE`, a failed search throws),
  no `FROM`. Envelopes only; each mail is routed to the sources whose declared sender (and subject
  test, where one exists) matches, and only those bodies are downloaded through the mail cache.
- **Sources stay declarative.** The seven document sources (`fetchMailDocuments`), the stream
  sources (payment receipts, utility bills, transfer mails and wires, MetLife receipts, shipment
  mails, the unread-shipment reporter) and broker mail each declare `{sender, wantSubject?, decode}`
  as today; the router replaces only their fetch. A routed mail goes to the source's existing
  pending list (`pendingSend.ts`) or document ledger, so the send side, its final answers and its
  retries are unchanged.
- **Bootstrap stays per source.** A source with no cursor of its own still gets its one window
  read (45 / 30 days) on first run; after that it has only the global cursor. A per-source cursor
  is kept only as «bootstrapped at UID n», so adding a source later reads its window once.
- **Gmail query sources** (`gmraw`: Shopify confirmations) need their own `X-GM-RAW` search; run it
  on the same connection only when the probe saw new mail.
- Broker mail keeps its own watermark (`.broker-email-state.json`) until it is moved onto the
  router; it can be routed in a later step without changing its decision file.

### 1b. A run kind and a job kind

- **`mail` run kind** (`INGEST_POLL_KINDS` gains `mail`; `ingest_runs.kind = 'mail'`), runner
  `ingest/src/runner/mailPoll.ts`, units: `mail` (probe + route + the document fetchers' writes) →
  `inbox` (only when a document source staged a file: the inbox pipeline is the exclusive resource
  it already is) → the sends (`transfers` with the two settles, `utility-bills` without alarms,
  `payment-receipts`, `metlife-receipts` → `metlife-read` when a receipt was stored, `shipments`
  (the shipment check only; carriers stay hourly), `apple`, `broker-imports` (Fintual and Racional
  mail; a Racional crawl request is left to the next hourly)).
- **`ingest.mail` job** (`JOB_KINDS`): priority 30 (below hourly 40), dedupe key `ingest.mail`
  (at most one queued), stale after 10 min (the next one supersedes it), holds `ingest-service`.
- **Scheduler:** a `mail` slot every `INGEST_MAIL_INTERVAL_MINUTES` (default 2; the probe makes 1
  affordable), skipped while an hourly or nightly is queued or running (they read mail too until
  wave 2 removes it; after wave 2 they do not, and the skip stays only for a queued nightly).
- **What leaves the hourly:** the `mail` unit, transfers, utility bills, MetLife receipts, the
  shipment check, Apple, broker mail imports. The hourly keeps the bank sessions and their imports,
  the inbox when a bank listing dropped a file, the cupo check, the settles (cheap server tasks:
  they pair what the bank sessions just brought in), Fintual wallet, carrier tracking (it has its own
  cadence and a 17TRACK quota), Racional, promotions, MetLife's portal read. The daily keeps
  everything (it is the sweep).

### 1c. Recording a frequent run

- **A quiet mail run records nothing durable.** `ingest_runs` and `jobs` are never pruned; at a
  2-minute cadence that is ~260 000 rows a year each. A run that found no mail and failed nothing
  deletes its job and run rows on completion (or never writes the run row: the probe answers before
  the server writes one — decide in the build), keeping only a counter (`mail_poll_quiet_count`,
  last probe time) for the Activity page.
- **Prune what is kept:** `ingest_runs` of kind `mail` and their `jobs` older than 30 days, in the
  same daily pass that prunes `app_messages`.
- **Failure rules by time, not count.** `hourlyFailureBadges` badges a new failed label at once
  (fine at 1/hour, noisy at 1/2 min: one Gmail blip). The mail run badges a failed label only when
  it has failed for 10 minutes (or 3 runs, whichever is longer). The triage's `RECENT_RUN_MS` and
  `REPEATED_MIN_SPAN_MS` (`conditionTriage/families/ingestUnit.ts`) gain a `mail` entry; `expect_by`
  for a transient mail failure is now + 15 min.
- `ingest-unit:mail:<unit>` and `ingest:mail` join the condition key list (and the triage
  registry spec); `ingest:mail` is not on the push allow list.

### 1d. Done when

A store mail reaches the calendar within the interval plus a run (target: under 3 minutes); the
hourly's mail steps are gone; the Gmail logins per hour are ≤ 60 / interval + bank-run needs; a
quiet day adds no rows.

## Wave 2 — one poll with a profile

Replace `hourlyPoll.ts` and `dailyPoll.ts` with one graph, `ingest/src/runner/poll.ts`, run with
a profile the server sends:

```ts
type PollProfile = {
  santander: "full" | "balance" | null; // the server's decision, as today
  lider: "nightly" | "poll" | null;
  sweep: boolean;   // import whatever is staged, not only what this run staged; settles with alarms
  tail: boolean;    // statement JSON → ledger integrity → cfraser backup (+ backup mail, holidays)
};
```

- **The gates become derived.** Atoms already declare `needs` / `provides`. In a non-sweep run an
  import atom runs when an atom that provides its input staged something this run; in a sweep it
  always runs. This replaces the hourly's hand-written `sdSaved > 0 || lsSaved > 0 …` gates and the
  18-variable «activity this hour» note: each step reports what it staged / inserted, the run sums.
- **The daily-only portals become ordinary decided units.** AFP UNO, AFC, payslips and MetLife are
  already server decisions; they ride whichever poll the server puts them on (the 22:30 one, as now).
- **Unit ids unify.** Today hourly `metlife-receipts` / `metlife-read` vs daily `metlife`, hourly
  `imports` vs daily `inbox` / `santander-imports` / `card-checks`, hourly `santander` vs daily
  `santander-session`. Pick one set; at deploy, open `ingest-unit:<poll>:<old id>` keys are
  resolved by a migration hook with a note (they come back under the new id if still failing).
- **Kept:** `ingest_runs.kind` `hourly` / `nightly` (now: the profile's name), job kinds, dedupe
  keys, `ingest:nightly` / `ingest:hourly` keys (on the push allow list), step labels, log files.
- `DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS` (contracts) become one `POLL_UNITS` with, per unit, the
  profiles it can appear in; `lanes.test.ts` runs every unit alone under both profiles.

## Wave 3 — the daily at 22:30 (the slot built; the deletions wait for wave 2)

With wave 2, the daily is the 22:30 slot run with `{santander: "full", lider: "nightly", sweep:
true, tail: true}`; there is no 22:00 slot.

- `decideIngestRun`: one :30 grid; the slot whose Chile hour is `DAILY_SLOT_HOUR_CHILE` (22)
  requests kind `nightly`, the rest `hourly`. «Answered» keeps today's meaning per kind (a missed
  22:30 runs at wake as the daily, absorbing the hourly slot).
- **Deleted:** `nightlySlotAtOrBefore`'s 22:00, `BALANCE_POLL_NIGHTLY_CLEARANCE_MINUTES` (21:30 is
  60 min before the daily: outside the scraper's 30-min run guard, so it may read Santander again),
  `DAILY_RUN_REPEAT_WINDOW_MINUTES` (no hourly runs next to the daily any more).
- **Margin:** Santander's maintenance starts ~23:00 (Codigo 16). The Santander session is the
  daily's first unit (~63 s), so 22:30 leaves ~30 min instead of ~60 for a late start (machine
  awake late, a deploy holding the queue). Accept, or start the daily at 22:30 with priority over
  any queued deploy until its Santander unit is done (the deploy already waits for it).
- **The 22:00 that is written down:** 22 non-test source files mention it (UI copy, i18n, comments on
  transfer-mail deadlines «until the 22:00 bank feed lists it», the triage's next-slot `expect_by`,
  the demo's generated run history `demoData/ingestHistory.ts`), plus the docs
  (`ingest-protocol.md`, `ingest-sources.md`, PARSERS.md «Daily scheduled run»). One sweep, same
  commit.

## Wave 4 — daily maintenance off the bank slot (optional)

Statement JSON, ledger integrity, holidays, the backup mail and the cfraser backup need no bank
session. They can be a `maintenance` profile on their own slot (e.g. 23:30, after the daily), so a
bank failure or a hung session at 22:30 never delays the off-machine backups. Order inside stays:
statement JSON → ledger integrity; cfraser backup last (nothing else writes under `cfraser/`).
Only worth it if a daily run is ever seen holding the backups back. **Decided against for now
(2026-12-20):** the ingest service takes one run at a time, so a maintenance run on its own slot
queues behind a hung daily anyway; it would only rescue the close when a unit threw before it. A
new run kind would also need its own keys and a place on the push allow list.

## End state — a task registry (direction, not a wave)

Each task is `{id, resources, due(now, state) → PollDecision, after, triggeredBy}`; the scheduler
groups whatever is due into a run by resource, and «hourly», «daily», «mail» are names for common
groupings. Waves 1–3 get most of the way (decide functions per read, one graph, derived gates); the
remaining step is letting the server send the set of due units instead of a profile. A new
15-minute task is then one registry row and one atom.

## Later, when it shows

- **Split `ingest-service`.** The service takes one run at a time and every job holds the same
  resource. After wave 1 the hourly is shorter (bank sessions only), so a mail run waiting a minute
  behind it is acceptable. Split into `browser`, `inbox`, `mail` (service-level locks, the lanes'
  FIFO locks lifted across runs, concurrent `POST /runs`) only once `job-waiting:ingest.mail` or
  the mail latency says so.
- **IMAP IDLE** instead of the probe: lower latency, but a long-lived connection in the service and
  the server no longer deciding WHEN. Not worth it while a 1–2 minute probe is cheap.
- **Santander full vs balance.** Check whether the daily still needs the full session or whether
  a balance poll plus the facturación JSON read covers it: one session shape fewer to keep working.

## Open questions

- Mail interval: 1, 2 or 5 minutes (the probe makes all three cheap; 2 is the proposal).
- Should a mail run that wrote a movement (transfer mail) push, or stay silent as the hourly is?
- Wave 3 margin before 23:00: accept 30 min, or keep the daily's Santander unit ahead of a deploy?
