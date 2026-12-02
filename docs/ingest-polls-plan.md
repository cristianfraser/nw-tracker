# Ingest polls plan: atoms, molecules, faster mail, parallel lanes

Status (2026-12-02, branch `worktree-ingest-polls`; reviewed against the code, corrections folded in):

- Wave 1 — done: per-step time limits with process-group kill, one Gmail session per mail command (`MailSession`).
- Wave 2 — done: per-source mail cache (`email/mailCache.ts`), a body downloaded once.
- Wave 3 — done: server tasks `transfer_notices_settle`, `incoming_wires_settle`, `utility_bills_settle` (transfers and wires every hourly poll,
  bills hourly only when bank lines landed, with `alarms: false`; all nightly with alarms), `utility.bill` v2 with `next_period`; then the seen-only cursor with on-disk pending
  (`email/mailCursor.ts`, `email/pendingSend.ts`) for payment receipts, utility bills, transfer mails and wires, MetLife receipts and
  shipment mails. Stable ids first: a mail without a Message-ID is `nomid-<hash>`, attachments named by the message id.
- Wave 4 — done: the atom registry (`ingest/src/runner/atoms.ts`: every step declared once with its script, resource, time limit,
  `needs` and its forms — the polls that run it, arguments, step label; `stepTimeouts.ts` keeps only the limit classes) and the shared
  chains (`molecules.ts`); `hourlyPoll.ts` / `dailyPoll.ts` order and gate, and build every step from the registry (order, labels,
  arguments and gates unchanged; `atoms.test.ts` pins scripts, ids and labels per poll). Renames: `runHourlyPoll` / `runDailyPoll`,
  logs `cfraser/hourly-poll.log` / `daily-poll.log`, run titles «Hourly poll» / «Daily poll» (es «Consulta horaria» / «Consulta diaria»).
  Kept: `ingest_runs.kind`, job kinds and dedupe keys, condition keys, contracts, routes, step labels, env vars, plist labels.
- Wave 5 — done (code and tests; not yet run live): lanes (`ingest/src/runner/lanes.ts`). Each poll declares units in
  the order it always ran them, each naming the units it waits for; `NW_TRACKER_PARALLEL_LANES` (default on) runs units
  without a path between them at the same time, off runs them in declared order (the old sequence, `runners.test.ts`).
  The report lists steps in declared order either way. Exclusive resources (the inbox, each browser session) are
  FIFO locks; `NW_TRACKER_PARALLEL_BANK_SESSIONS` (default off) keeps every browser session — Santander, Lider and the
  portals — on one lock, one window at a time. Atoms gained `provides` beside `needs`; `lanes.test.ts` holds every poll
  to them with random step times, and compares results, steps and notes with lanes off across gate scenarios. Shared
  state: the document ledger and the run guard are locked (`fileLock.ts`), each step has its own result file, step
  output is written to the log as one block. Server timeout: the client sets none; Node's fetch default (300 s for the
  response headers) then counts as a connection failure the client resends, so a queued send rides it out; a longer
  timeout would need an undici dispatcher (a dependency) — not done.
  **Departures from the diagram below, to keep the old order with lanes off and the server's write order:** the daily
  poll imports the card feeds after the inbox pipeline (only the sessions start with the run); the closing checks
  (mirrors, cupo, mortgage match) keep their place before the pairing sends, the hourly cupo check right after the inbox;
  the pairers stay whole commands after barrier 1 (their reads are cheap since the cursors); shipment mails, broker
  mail and AFP UNO start with the run; AFC and payslips follow Racional, one portal after another.
  Remaining: a supervised trial of `NW_TRACKER_PARALLEL_BANK_SESSIONS=1` on the home server; the first live runs with
  lanes on (watch the run log blocks, Keychain prompts while a browser and mail commands start together, Gmail
  connections: up to ~6 sessions at once in the daily pairing phase); then measure the polls' durations again. The mail
  pairers still wait for the bank lane (they need its lines): only the document fetchers, broker mail and shipment
  mails escape a hung session.

## Why

The hourly poll averages **319 s** (max 6187 s) and the nightly **741 s** (max 1327 s) over the last 14 days
(home server, `ingest_runs.steps_json`, 347 hourly / 15 nightly runs). Every step runs one after another,
each mail source opens its own Gmail session, and no step has a timeout, so one hung bank session blocks
the whole run (one balance poll took 5771 s). What runs is decided in three places: the server's
`runRequestExtras` (`server/src/ingestRunScheduler.ts`, rules in `ingestRunPolicy.ts`), the runners' staged-count
gates (`ingest/src/runner/hourlyPoll.ts`, `dailyPoll.ts`; renamed from `hourly.ts` / `nightly.ts` in wave 4) and the inbox pipeline's own steps
(`ingest/src/inbox/pipelineMain.ts`).

### Where the time goes (weighted by how often a step runs)

| Hourly | s / run | | Nightly | s |
|---|---|---|---|---|
| Mail steps, all together | ~160–195 | | Payment receipt mails | 216 |
| Lider BCI fetch (95 s when it runs) | ~79 | | Card statement parser audit (only after a parser change) | 132 |
| Santander balance poll (60 s when it runs) | ~53 | | Lider BCI fetch | 87 |
| Inbox pipeline (117 s when it runs, max 1809) | ~10 | | Santander fetch | 63 |
| | | | AFP UNO | 39 |

Mail per step (hourly avg): utility bills 47.5, shipment mails 39.3, transfer mails 36.5, broker mail 15.6,
Santander docs 11.1, Lider statement 9.7, Apple 9.5, Fintual docs 8.9, boletas 8.6, MetLife receipts 8.3.
Each costs ~4–6 s per Gmail session even when nothing is new: `archiveMails` opens one session per call
(`ingest/src/email/mailFetcher.ts`), payment receipts loops ~34 senders (`payments/paymentReceiptMailsMain.ts`),
utility bills 3 providers over 70 days, transfer mails two mailers plus the wires step. Each step also pays
~2 s for `npm run` + `tsx`.

## Vocabulary

- **Atom**: one read of the outside world, or one server task. It has inputs (what must be in first), an
  output (its `StepResult`) and the resource it holds (Gmail, the Santander session, the Lider session, a
  portal, the inbox folder, the server).
- **Molecule**: a chain of atoms with a trigger.
- **Run**: the hourly poll or the daily poll — a schedule of molecules.

The run stays the unit of job, lease, report and badge (`ingest_runs`, the job queue, `dailyRunLog.ts`). Atoms
are a structure inside a run, not jobs of their own.

## Atom catalog

| Atom | Resource | Needs first | Hourly | Daily |
|---|---|---|---|---|
| Mail fetchers that stage files: santander-docs, lider-statements, lider-boletas, fintual-docs, apple-mail, afc-cartolas, buk-payslip-mails | Gmail | — | ✓ (not afc, buk) | ✓ |
| Broker mail: `fetch:emails` → `check:broker-emails` | Gmail | — | ✓ (no check) | ✓ |
| Mail pairers (fetch and send in one command): transfer mails (+ incoming wires), utility bills, MetLife receipts, shipment mails, payment receipts | Gmail + server | card / checking lines in | ✓ small windows | ✓ full windows; payment receipts nightly only |
| Santander session (`fetch:santander`) | Santander Chrome profile | — | balance-poll mode, when asked | full |
| Lider BCI session (`fetch:lider-bci`) | Lider profile | — | when asked | ✓ `--retry-turnstile` |
| AFP UNO | portal | — | — | ✓ |
| AFC | portal | cartola mail (or the server's window) | — | gated |
| Buk payslips | portal | Buk mail; checking credits to pair | — | gated |
| Racional | portal | Racional mail import naming it | — | gated |
| MetLife portal read | portal + Gmail (login code) | MetLife receipts | when asked | when asked |
| Imports: santander-movements, checking-usd, lider-movements, broker imports, fintual-wallet, payslips, santander-statements | server | their fetch | gated | always |
| Inbox pipeline (one molecule, see below) | inbox folder + server | mail fetchers, the Santander session's checking xlsx | gated | always |
| Server checks: cc_payment_mirrors, contribuciones_bills, cc_bank_cupo_check, mortgage_card_match_check, synthetic_cc_payments_check | server | every card / checking import | after a trigger | always |
| Carriers: `track:shipments` | HTTP | shipment mails | ✓ | ✓ |

Both polls use nearly the same atoms; they differ in arguments (`--days`, `--balance-poll`,
`--retry-turnstile`, `--only-if-new`) and gates. One registry, two schedules.

MetLife and ClaveÚnica read their login codes through their own Gmail session (`ingest/src/email/codeMail.ts`),
so "Gmail" is not one exclusive resource: concurrent sessions are fine within Gmail's connection cap.

## Molecules

1. **Santander balance**: session → product summary → server compares → read only the products that
   differ → card movements: import → mirrors → contribuciones; checking xlsx → inbox pipeline; USD → import
   → cupo check `--recheck`.
2. **Lider**: fetch → import → contribuciones when rows were written → cupo check.
3. **Inbox pipeline**: kept as one molecule holding the inbox folder. It stops at its first failing step
   (`process.exit` throughout `pipelineMain.ts`) while the runner carries on past failures; splitting it
   into atoms would change that (e.g. importing statements after a failed organize).
4. **Broker**: mail → check → Fintual and Racional imports → `fetch:racional` when a mail named it.
5. **Pairing mails**: transfers, payment receipts, Apple, utility bills, MetLife receipts → MetLife portal read.
6. **Payroll**: Buk mail or portal → parse → Previred indicators → import. The Buk mail and the portal both
   treat "first to arrive is the month's payslip", so they must not run at the same time.
7. **AFC**: cartola mail (or the server's window) → AFC read.
8. **Closing checks**: cupo check, mortgage card match, statement JSON. The nightly runs the mortgage match
   before MetLife receipts (`nightly.ts`); harmless given its 5-business-day deadline, but it belongs here.

## Mail: faster without losing the retries

The date windows (2–70 days) are not only waste. Re-reading them retries, for free, a mail the server answered
with `retry`, a mail that failed to decode and a mail a later decoder fix can read. And the send is what makes
the server work: the pairer kinds (`bank_account.transfer_notices`, `utility.bill`,
`payment.processor_receipts`, `bank_account.incoming_wires`, `broker.notifications`) are all `ref: "read"`, so
the handler runs on every send, and that send is today the only trigger for re-pairing, movements written from
mail, re-dating and the overdue checks (`server/src/bankTransferNotices.ts`, `utilityBillsApply.ts`). Any cursor
must keep both.

Steps, in order:

1. **One Gmail session per command.** Pass one client into `archiveMails` instead of one session per call.
   No protocol change. Removes most of payment receipts' 216 s and the per-provider cost of the others.
2. **Download a body only for a message id not already archived.** Keep the windows and their retries;
   generalize utility bills' `--only-if-new` into a per-source cache keyed by message id. Searches stay cheap;
   only new mail is fetched and parsed.
3. **Move pairing and overdue work to the server**, triggered by stored rows: re-pair transfer notices when new
   bank rows land (a server task), overdue checks as server checks over stored notices and bills. Payment
   receipts need neither: they are paired when expense lines are built (`server/src/paymentProcessorReceipts.ts`).
4. **Then a cursor, source by source** (payment receipts first):
   - The cursor (UIDVALIDITY + last UID of All Mail) only marks mail as **seen**. Every matched mail is staged
     to disk per source and removed only when the server gives a final answer (applied, duplicate, conflict
     reported); a `retry` or a decode failure stays staged and is sent again next run.
   - Matching is a per-source search from the cursor onward (`UID <cursor>:*`, plus X-GM-RAW where needed):
     Shopify and Stripe receipts match on body text, so headers alone are not enough.
   - A UIDVALIDITY change falls back to one date-window read. Attachment file names and fallback message ids
     are built from the UID (`mailFetcher.ts`): a changed fallback id would make a new server row, so these
     must move to the Message-ID or a content hash first.
   - Which sources ever answer "nothing new but resend anyway" must be checked one by one before each moves.
   - **Utility bills need a contract change first**: an ENEL bill's period is the previous bill's
     `next_period`, which ingest strips before sending (`ingest/src/utilities/utilityBillMails.ts`). Either a
     new `utility.bill` schema version carries it, or ingest keeps the last decoded bill per account.
   - Unverified: how Gmail's All Mail UIDs behave under labels, spam and moves (a late mail with an old date
     gets a new UID, which favors the cursor).

A separate mail run every 15 minutes, if wanted later, is one more job kind (`ingest.mail`) with its own run
kind; it must not hold the whole ingest service, or it delays deploys (which need nothing running).

## Timeouts and retries per atom

| Atom kind | Timeout | Retry |
|---|---|---|
| Mail | ~2 min | connection errors only (exists: 15 s, 60 s) |
| HTTP calls to portals | 60 s | connection errors and 5xx, bounded; otherwise next run |
| Bank sessions (Santander, Lider) | ~10 min | never at once: next run (35-min gap, login latches, Lider's 20 h Turnstile latch) |
| Portals with an e-mailed code (MetLife, ClaveÚnica) | ~10 min | next run (code request limits) |
| Server tasks and checks | ~5 min | none: a throw is a bug |

- Steps are spawned without their own process group (`spawn("npm", …)` in `runner/steps.ts`), so a kill
  would not reach `tsx`, Chrome or Python. Spawn detached and kill the group.
- A timed-out step is its own outcome (`timeout`), not `failed`.
- A killed bank session must still record its attempt (`recordRun`, `.lider-runner-state.json`), or the
  35-minute gap is bypassed.
- The service heartbeats for the whole run, so a hung step is never "lost" — the timeout is what ends it.
- Spawn `tsx` directly instead of `npm run` (~2 s per step).

## Parallel lanes

Lanes inside one run, locks inside the ingest service (not job-queue resources):

```
start ┬─ Santander lane: session → its imports ───────┐
      ├─ Lider lane:     session → import ─────────────┤
      ├─ Mail lane:      fetchers and pairers' fetches ┤
      └─ AFP UNO (daily)                               ┤
                                                       ▼ barrier 1: bank lines and mail staged
            inbox pipeline (one molecule) → broker imports → Racional fetch → AFC → payslips
                                                       ▼ barrier 2
            pairing sends (transfers, receipts, bills, Apple, MetLife receipts → MetLife read)
                                                       ▼ barrier 3
            closing checks (mirrors, cupo, mortgage match, statement JSON)
```

Only AFP UNO among the portals is independent. Estimates, not measurements: hourly ~2 min, nightly ~4–5 min.

Shared state to fix before anything runs at the same time:

- `.scraper-documents.json`, the document ledger: unlocked read-modify-write (`documentLedger.ts`).
- Per-run `recent.json` archives, overwritten each run; `--only-if-new` reads the previous one.
- `.broker-email-decision.json` (removed and rewritten), `.cartola-pending.json`, the inbox organize manifest,
  `.lider-runner-state.json`.
- The step-result file is named `steps.length + 1`; the run writes one log file.
- The run report's step order and `runners.test.ts` assume sequential steps.
- Server side: handlers are synchronous IMMEDIATE transactions, so parallel sends queue behind a long cartola
  apply. Unverified: the ingest client's request timeout.
- Unverified: Keychain prompts and several visible browser windows at once on the home server. Santander and
  Lider together get one supervised trial first (a failed Turnstile latches Lider for 20 h).

## Manual runs and the guards

A run the user starts by hand (Activity «Run now»; the Cola's «Retry», which re-queues as manual) skips every
**preventive** guard and keeps every **serious** one. Scheduled runs are unchanged.

- Marker: the job payload `{slot, manual?: true}`. `enqueueIngestRun` ORs the flag with the queued job's, so
  coalescing (newest payload wins) never drops it and a click on a queued scheduled job sets it; a manual job is
  never stale and never «covered» by a daily run. Nothing reads the reason text.
- Request: `IngestRunRequest.manual` (optional `true`, left out when false; an added optional field, no version).
- Skipped: the server's «bank tried < 35 min ago» and «within 45 min of 22:00» checks (`decideSantanderBalancePoll`,
  `decideLiderPoll`), the runner's 35-min vetoes (`santanderVeto`, `liderVeto`, time branch only), the Santander
  fetcher's 30-min run guard (hourly balance poll form + `--min-interval=0`), Lider's Turnstile latch (`decideLiderPoll`,
  `liderVeto`; hourly fetch + `--retry-turnstile`). Never `--force` (it re-downloads recorded documents).
- Kept: Santander `login_latched`, Lider `login_rejected`.
- Daily poll: its Santander session always passes `--min-interval=0` (once a day at a fixed time; a manual hourly at
  21:45 must not make the 22:00 session refuse). Step labels never change.
- The run log notes «manual run: preventive guards skipped» once; the manual run's attempt is recorded like any
  other, so the 35-min gap applies to the next scheduled poll.

## Names

Change display and code names only: UI copy (i18n), function names (`runHourly` → `runHourlyPoll`), log
files. Keep stored identifiers: the `ingest_runs.kind` CHECK (`nightly` / `hourly`), job dedupe keys,
condition keys (`ingest:nightly`, `ingest:hourly`), the contracts — and **step labels**, which failure badges
compare with the previous poll's (`server/src/dailyRunLog.ts`).

## Not doing

- **One shared tick for ingest and the server's market sources** (`SYNC_SOURCES`). The run is the unit of
  job, lease and report; market sources gain nothing from it, and the global sync runs where the ingest
  scheduler is off. The ingest due rules already live in one place (`ingestRunPolicy.ts`).
- **Per-atom job-queue resources.** Lanes lock inside the service.
- **IMAP IDLE.**
- **Live quotes** stay their own job.
- Fintual is not duplicated: the server asks for goal balances (`fintualRealAssetNav.ts`), ingest for wallet
  interest and positions; they share only the cookie.

## Waves

1. **Timeouts and one Gmail session per command.** Per-step timeout, spawned as a process group, a
   `timeout` outcome, bank attempts recorded on kill; `archiveMails` takes one client. No contract change.
   Smallest step with the largest effect (the 216 s and the hangs).
2. **Fetch only new bodies.** Per-source cache by message id; windows and retries stay.
3. **Server-side pairing and overdue, then the cursor.** Server tasks and checks for transfer notices and
   bills; then the seen-only cursor with on-disk staging: payment receipts first, utility bills after the
   `utility.bill` version bump; stable ids before the cursor.
4. **Atom registry and renames**, once the lanes need them.
5. **Lanes.** Mail lane beside one bank session first; Santander and Lider together after a supervised trial.
