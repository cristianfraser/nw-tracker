# Everything in «Needs attention»: one queue for every failure, broken invariant and stuck wait

Plan of 2026-12-18. The user took every recommendation of §8 the same day. W1–W5a are built
(2026-12-18); W5b (the grocery rules, migration 451) too; W6 is not.

«Needs attention» (`/panel/activity`, `appMessagesAttention`) lists every open condition: a
notification with a `condition_key`, which stays open until the code path that sees the condition
end resolves it (`appMessages.ts`, AGENTS.md «A notification that reports a condition which can
end…»). Condition triage (`docs/condition-triage-plan.md`, `server/src/conditionTriage/`)
investigates open conditions, but today only `broker-balance:` and `broker-holding:`.

Much of what breaks never gets there. A route 500 and an unhandled rejection only reach
`cfraser/server.log`. A scheduled job whose run throws is a `console.error`. The cache warmer, the
job-queue tick, the market session edges and the triage's own pick fail silently. Every failed
ingest step folds into one `ingest:nightly`. A bank login latch vetoes the hourly read with nothing
raised. This plan makes each of those either:

- **a keyed condition** with a stated end rule;
- **a keyless finding**, a one-shot fact the user reads once and nothing ends; or
- **only a log**, on purpose, with the reason written down (§6).

It also lets the triage look at every family. A family without a synthesizer gets coded rules only
(`disclosure: none`, the privacy rule of the triage plan §5). `grocery-receipt:` is the first new
family (§5).

Rules this plan keeps:

- **Only the code path that sees a condition end resolves it.** A finding never resolves anything.
  The new end rules are each one code path: the next ok run, the next passing check, a quiet
  period checked by a sweeper.
- **No state from text.** Nothing branches on a title, a body or an error message. Error signatures
  are hashed into the key and kept in their own table. Grocery failures get a structured failure
  code, not a match on the parser's error string.
- **The server is the only database writer.** The ingest service reports through the ingest API.
  The one exception is the deploy agent, which already writes messages with `sqlite3` (§2.6).
- **The repo is public.** Keys, tables and findings hold personal values only in the live
  database. Nothing in this doc, the tests or the fixtures names a real account, amount or merchant.

## 1. Which of the three, decided by one question each

1. **Is there a code path that will see it end?** That covers the next run of the same job, the next
   read of the same figure, the next pass of the same check, or a period with no recurrence. Then it
   is a **keyed condition**. The key names what can end, never a single occurrence.
2. **Is it a fact about one past event, with nothing to wait for?** For example: an import merged
   lines, a fix was applied automatically, a calendar changed. Then it is a **keyless finding**
   (unchanged).
3. **Does it heal inside its own bounded retry, or is it reported in full by something else that
   already keys it?** Then it is **only a log**, and §6 says which key covers it.

A condition never stands for a single occurrence of a recurring thing. «The warm failed at 03:10» is
a log line. «The warm has not completed since 03:10» is the condition.

## 2. New machinery

### 2.1 `scheduler-run:<job>`: one seam in the scheduler kernel

`ScheduledJob` (`schedulerKernel.ts`) already raises `scheduler-next:<job>` when `next()` throws.
It does nothing when `run()` throws, and nothing when a run returns `"failed"` with its retry budget
spent. That covers about ten jobs at once (§3.3): the warm lanes, the job-queue and ingest-runs
ticks, the usage log, the market session edges, the live-quote jobs, and the triage pick.

- **Raise:** the job's run threw, or returned `"failed"`, on **2 consecutive runs spanning at least 15
  minutes**. The job spec can override this with `failingNotifyAfter: {runs, ms}`: the live-quote
  scheduler, which retries at 15 s and 45 s, only after a whole session hour. The notification is
  raised once per streak («Scheduled job failing: <job>»). Its body carries the last error and the
  streak's start.
- **End rule:** the next run that returns `"ok"` resolves it. The streak is kept in memory, the same
  as `nextFailing`. A restart starts a new streak, and the first ok run of the new process resolves
  any open key.
- **A job that owns its failure key** declares `failureCondition: "own"`: `db-backup`,
  `late-documents`, `demo-market-publish`, and `sync:scheduler` through its per-source streaks. Its
  `"failed"` returns raise nothing here. **A throw always raises `scheduler-run:<job>`**, because a
  throw is the job's code breaking, not the outcome the job reports. Example: the db-backup job's
  message prune throws today with nothing raised.
- **Fixes that ride along**, because the seam would otherwise report a bug as a failure:
  - `market:session-edge` sets `handledUntilMs` before it runs the due edges, so an edge that throws
    is lost. It should advance past each edge only after that edge ran.
  - `flushUsageLog` empties its buffers before the write. Keep them on a failed write, capped at one
    flush's worth, and return `"failed"`.
  - The job-queue tick dies on the first bad job (an unknown kind, a null `jobById`), so every later
    job in the pass is skipped. Each job is dispatched in its own `try`. A throwing dispatch goes to
    error tracking (§2.2) and the tick goes on.

### 2.2 Error tracking: `error:<signature>`

A new module, `runtimeErrors.ts`, with migration 449 or the next free number at build time.

**What is recorded:**

- every route error that answers 500 (`terminalErrorHandler`);
- every `unhandledRejection`;
- a new `uncaughtException` handler. It records, then exits 1 so launchd restarts the process.
  Keeping a process alive after an uncaught throw hides corrupted state; decision §8.4.
- the `res.on("finish", ensureCacheFresh)` hooks in `index.ts`. A throw there is an uncaught
  exception today, so it gets its own guard that records it.
- a dispatch that throws in the job-queue tick (§2.1).
- the ingest service's own process errors, through the ingest API (§2.5).

**What is not recorded:**

- 4xx answers: `InputError`, `DisplayUnitRequestError`, `IngestRefusal`, `IngestConflict`. These are
  answers, not errors.
- an aborted client connection;
- `DEMO_MODE`, where the logs are Render's;
- Vitest, unless a test asks.

**The signature** is three parts:

- **where:** the route pattern (`req.baseUrl + req.route.path`, never the URL with its ids),
  `process:unhandledRejection`, `process:uncaughtException`, `cache:finish`, `queue:dispatch:<kind>`
  or `ingest-service`;
- **the error class:** the constructor name, plus the SQLite `code` when there is one (so
  `SQLITE_BUSY` and `SQLITE_CONSTRAINT_*` are separate signatures);
- **the normalised message:** digits become `#`, quoted strings `«…»`, ISO days, uuids and hex runs
  placeholders, cut at 200 characters.

The key is `error:<first 16 hex of sha256(signature)>`. It stays well under the 200-character key
limit, and it holds no text.

**The table** `runtime_error_signatures` has one row per signature:

| column | holds |
|---|---|
| `hash` | the hash, the primary key |
| `where` | the signature's first part |
| `error_class` | the signature's second part |
| `message_norm` | the signature's third part |
| `sample_message`, `sample_stack` | the first occurrence's raw message and stack top (12 frames, 4 KB) |
| `first_seen`, `last_seen` | when it was first and last seen |
| `count` | how many times it was seen |
| `notified_at` | when it was last notified |

The sample stays in the local database only, like findings do. It is the one place a raw message is
kept. The notification body shows `where`, the class, the normalised message and the count, never
the sample. The Activity page can show the sample on demand.

**Rate limits:**

- At most one database write per signature per minute. Occurrences in between are counted in memory
  and added at the next write.
- **One notification per signature while it is open:** `hasOpenAppMessage(key)` is checked first.
- **At most 20 open `error:` conditions.** Past that, new signatures are counted in the table and
  raise one `error:overflow` condition, so a storm cannot flood the queue.

**End rule, a quiet period:**

- A sweeper resolves an open `error:<hash>` once its `last_seen` is **7 days** old (decision §8.3).
  It runs hourly as a `ScheduledJob` called `runtime-errors-sweep`, so its own failure is
  `scheduler-run:runtime-errors-sweep`.
- `resolved_by` is `'check'`, because the sweeper is the check. Migration 446's CHECK allows only
  `'check'` and `'hand'`, and no new value is needed.
- A condition resolved by hand comes back on the next occurrence: it is no longer open, so the next
  record notifies again.

**The recorder never throws:**

- It runs inside its own `try`.
- When the database is the failure, or is inside a transaction (`db.inTransaction`), it defers with
  `setImmediate`. When the write still fails (`SQLITE_BUSY`, the database closed), it writes one
  `[runtime-error]` line to stderr and keeps the occurrence in a capped in-memory map, flushed by the
  next record or sweep.
- It is never called from inside `insertAppMessage`, so a failing message write cannot recurse.

**What it cannot store:** a crash before the database opens, such as a failed migration,
`assertAccountsPlaced`, or the card-to-card sync at boot. The process dies first. Those are covered
out of process (§2.6).

### 2.3 `check-failed:<check>[:<part>]`: a check that could not run

Today a check that *finds* a difference has a key. A check that *throws* has none, or is folded into
a step failure:

- the series identity and P/L identity checks in the warm (`console.error` only);
- the cache canary's «could not run» (a keyless log);
- a ledger integrity section that throws (step failure only, with its keys left alone).

They become `check-failed:series-identity:<unit>`, `check-failed:pl-identity:<unit>`,
`check-failed:cache-canary` and `check-failed:ledger-integrity:<section>`.

- **Raise:** once while none of the key is open.
- **End rule:** the next run of that check that completes, whatever its verdict.

`late-document-check` already follows this shape and keeps its key.

### 2.4 Stuck waits and the job queue

These are all server-side, read from the job and run rows:

- **`job-overdue:<kind>`:** a running job that still heartbeats past its kind's expected length.
  The nightly gets 3 h, the hourly 90 min, a unit run 60 min. The deploy and the gate are left out:
  their leases are short and their agents report. This is the run with no overall deadline, which
  holds the ingest service and keeps every later run `busy`. **End rule:** the job completes, fails
  or is lost.
- **`job-waiting:<kind>`:** a queued job not started 2 h (hourly, unit) or 3 h (any other kind) after
  it arrived, together with the structured `busy` / `resource` reason it waits on. Built: the anchor
  is `created_at` for executor-dispatched kinds (every refusal moves their `not_before` on) and
  `not_before`, when later than arrival, for claim kinds. **End rule:** the job starts,
  or it is cancelled or superseded.
- **`ingest-unreachable` for every kind.** Today it is raised only on the second unreachable answer
  for a nightly slot. It becomes: 3 consecutive unreachable dispatches of any ingest kind, or the
  nightly rule, whichever comes first. The end rule stays the same: any answer from the service.
- **`bank-login:<bank>`**, from the report state the server already reads
  (`santander_state.login_latched`, `lider_state.latched`):
  - A **rejected credential** or a **challenge latch** raises at once: only a person clears it.
  - Lider's `hand_check` latch (the session ended, or the site shows its bot check) raises at once
    too: only a person signs in there. With `solve_bot_check` on (the default) it is a Turnstile latch instead, which
    clears itself after 20 h and raises only when a second one follows with no clean read between. The state's optional `login_latch`
    (`credentials` or `challenge`) is an addition of the build, for the body.
  - **End rule:** a report whose state shows the latch cleared.
  - The hourly veto stays a skip on its unit, so the run is not failed.

### 2.5 Ingest: one key per failed unit, keyed notices, and the service's own errors

**Per-unit keys (decision §8.1).** Today every failed step of a nightly is in the body of the one
`ingest:nightly` notification. The proposal is `ingest-unit:<poll>:<unit>`, one per failed unit:

- The unit ids are stable, from the contracts' `DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS`.
- **Raised by** `recordIngestRunMessage` for each unit with a non-quiet failed or timed-out step. For
  the hourly poll, only where `hourlyFailureBadges` would have badged it.
- **End rule:** a later non-dry run of that unit that passes. The run can be a poll or a unit run,
  but a skip is not a pass. This replaces `unitRunsCoverLatestNightlyFailure` with the plain rule
  per key.
- **`ingest:nightly` / `ingest:hourly` stay** for what is not a unit's failure: a runner crash
  (exit 70, «runner crashed»), a lost run, a report that never came, and the units `not_started`
  because an upstream unit threw. For example, the backups and ledger integrity skip silently today
  when `statement-json` throws.
- The run's own message becomes a log when every failure in it has its unit key, so one failure is
  not two notifications.
- The local macOS alert of a failed nightly stays.

**Keyed notices (decision §8.7).** Some step notices describe a state that recurs every run until it
is fixed:

- a short card listing;
- a failed other-currency statement for one card;
- «USD account not reached», which today is even an *ok* step detail;
- a Racional movement detail staged unopened;
- a backup over its size threshold;
- contribuciones not filed.

Today each run writes a new keyless notice. A step notice gets an optional `key`, built from a closed
list of families in the contracts (`ingest-notice:<atom>:<subject>`, the subject a card's last4, a
currency or a broker, never an amount). The field is optional, so an older feeder still parses, the
same skew rule as `notices` and `failure`.

- **Raise:** once while the key is not open.
- **End rule:** a later run of the same atom whose notices lack the key.
- Unkeyed notices stay keyless findings.

**The ingest service's own errors.** The service has no `unhandledRejection` or `uncaughtException`
handler. A crash orphans the run in flight, and the job is later written off as lost with no cause.

- New handlers write the error to the service log and send `POST /api/ingest/errors` (ingest access
  rules), which records `error:<signature>` with `where: ingest-service`. Then the handler exits.
- The same route takes «report giving up» from `reportWithRetry`, which today is log-only on the
  ingest side.

### 2.6 `server-down`: the crash the server cannot store

A failed migration or a boot assertion kills the server before it can write anything. launchd
restarts it in a loop.

- The deploy agent already runs every 3 minutes, already checks `/api/health`, and already writes
  messages with `sqlite3` outside the server.
- It raises `server-down` when health has not answered for 10 minutes outside a deploy it runs. The
  body says to look at `cfraser/server.log`.
- **End rule:** the agent resolves it on the first healthy answer.
- A database that cannot be opened at all cannot hold the message either. Then the only signal is
  the agent's own log and the nightly backup mail not arriving. That was accepted (decision §8.5);
  since 2026-12-18 the external heartbeat closes it: no healthy server, no ping, a healthchecks.io
  «down» push (`docs/push-alerts-plan.md`), and `server-down` itself pushes on raise and resolve.

## 3. Inventory: every unkeyed failure today, and what it becomes

The sites below come from a read-only pass over `server/src`, `server/scripts` and `ingest/src` on
2026-12-18. The ones the design leans on were checked by hand. Functions are named, not lines.

### 3.1 Process and HTTP

| Site | Today | Becomes |
|---|---|---|
| `terminalErrorHandler`, any 500 | stderr | `error:<sig>` (§2.2) |
| `process.on("unhandledRejection")` (`index.ts`) | stderr | `error:<sig>` |
| no `uncaughtException` handler (server) | the process dies, launchd restarts it | handler: record, then exit 1 |
| `res.on("finish", ensureCacheFresh)` (`index.ts`) | a throw is uncaught | a guard records `error:<sig>` (`cache:finish`) |
| a timer callback outside a `try` (`yahooPriceStream` flush check, demo arrivals) | uncaught | covered by the handler; the stream's flush check gets its own guard |
| a failed migration, `assertAccountsPlaced`, card-to-card sync at boot | boot crash loop | `server-down` from the deploy agent (§2.6) |
| a `gracefulShutdown` step failure | stderr, exit 1 | log only (§6) |
| ingest service: no process handlers | crash, the run is orphaned | handlers that log, send `POST /api/ingest/errors`, then exit |

### 3.2 Database

| Site | Today | Becomes |
|---|---|---|
| `SQLITE_BUSY` / `SQLITE_CONSTRAINT_*` anywhere (no special handling; better-sqlite3's default 5 s timeout) | a thrown Error in the caller | its own signature through the caller: a route gives `error:<sig>`, a job gives `scheduler-run:<job>`. No retry is added. |
| `flushUsageLog` empties its buffers before the write | samples lost, stderr | buffers kept on failure; the job returns `"failed"`, which feeds `scheduler-run:usage-log` |
| corrupt sync state or Banco Central gate file | a keyless notification, the file moved aside | stays a keyless finding: a one-shot that heals itself |
| `pruneAppMessagesAfterDailySnapshot` throws inside the db-backup job | the kernel logs it | `scheduler-run:db-backup` (a throw always raises, §2.1) |

### 3.3 Scheduler, sync and live quotes

| Site | Today | Becomes |
|---|---|---|
| any `ScheduledJob` run that throws | stderr | `scheduler-run:<job>` |
| `job-queue` tick «tick failed» | log, returns failed | `scheduler-run:job-queue`; jobs isolated per dispatch |
| `ingest-runs` producer tick | log | `scheduler-run:ingest-runs` |
| `usage-log` | stderr | `scheduler-run:usage-log` |
| `cache-warm:slow-lane`, `cache-warm:midnight`, `cache-warm:change-log` | the inner catch logs | the warm's own key (§3.4); a throw that escapes is `scheduler-run:<job>` |
| `market:session-edge` | stderr, and the edge is lost | `scheduler-run:market:session-edge`, and the lost-edge fix |
| `live-quotes:scheduler` with every ticker failed | warn, retries at 15 s and 45 s | `scheduler-run:live-quotes:scheduler` after a session hour of failures |
| `live-quotes:watchlist-history`, `live-quotes:sync-dimming` | stderr | `scheduler-run:<job>` |
| `condition-triage-pick` throws | stderr; `condition-triage` is not raised | `scheduler-run:condition-triage-pick`, never triaged (§4.3) |
| one ticker's quote fails (`recordMarketSymbolFetchError`) | a table row, a warn | `live-quote:<symbol>` for a held or watchlisted symbol whose fetches failed through one whole session of its market (built as the whole session, not a 6.5 h fallback); resolved by the next fetch that works (decision §8.10) |
| a live FX pair fails | warn; readers keep the stored close | `live-quote:<pair>`, same rule; the fx day starts at 01:00 Chile (Chile's DST shift is at midnight), ends 17:05 New York |
| `yahooPriceStream` open, frame or close errors | reconnect with backoff | log only (§6) |
| `yahooPriceStream` write failures | stderr | `error:<sig>` (`stream:write`) |
| `globalSyncAll` fatal catch («sync:all») | in the Sync log's errors only | the `sync:all` pseudo-source joins `recordSyncSourceOutcomes`, so it gets the `sync:<source>` streak rule. Check at build whether it reaches the streak today. |
| `globalSyncAll`'s `finally` (run log, state save, outcome recording) is not guarded | a throw skips the outcome recording | each part guarded; a throw is `scheduler-run:sync:scheduler` |
| Fintual auth failed (warn, `{pending:false}`) | not a step error, so no streak | a step error of `fintual`, so it gets the `sync:fintual` streak |
| «official serie price check failed» pushed to errors | the Sync log only | check at build whether it reaches the streak; if not, a source of its own |
| missing Banco Central credentials | warn «skip» | `config:bcentral-credentials`, resolved when present |
| Banco Central «no newer series», SBIF backoff | warn | log only (§6); a series that stops advancing is a follow-up (§7) |

### 3.4 Warm and cache

| Site | Today | Becomes |
|---|---|---|
| `runWarm` failure, from any trigger | stderr; no retry until the next invalidation | `cache-warm`, raised by `runWarm` whatever triggered it; resolved by the next complete warm |
| slow lane failure | stderr | `cache-warm` |
| series and P/L identity checks that throw | stderr | `check-failed:series-identity:<unit>`, `check-failed:pl-identity:<unit>` |
| cache canary «could not run» | a keyless log | `check-failed:cache-canary` |
| cache canary mismatch with `CACHE_CANARY_NOTIFIES = false` | a keyless log | unchanged until the flag is on (decision §8.11) |
| `latestMovementOrderLog` order flip | a keyless notification | stays a keyless finding |
| `ensureCacheFresh` throws on a request | the request fails | `error:<sig>` through the route |

### 3.5 Job queue and ingest receiver

| Site | Today | Becomes |
|---|---|---|
| a running ingest job still heartbeating past its kind's length | nothing | `job-overdue:<kind>` |
| a queued job waiting on `busy` / a resource for hours | nothing | `job-waiting:<kind>` |
| hourly or unit dispatch unreachable | log, the job released | `ingest-unreachable` after 3 consecutive (§2.4) |
| a claim followed by a throw before dispatch (`markIngestRunRequested`, extras) | the job is lost when the lease ends | `error:<sig>` (`queue:dispatch:<kind>`); the job is released, not left running |
| «Job lost: <kind>» (not an ingest run) | a keyless notification | stays keyless: one job, one fact |
| «Unit run dropped», «Unit failed: <label>» | keyless | stays keyless: a run by hand, read by the person who ran it. It never resolves a unit key unless it passes. |
| an ingest handler throws (500) | the feeder records a step failure | `error:<sig>` (the stack) plus the unit's key (the outcome) |
| a server task with `ok: false` | a step failure | the unit's key |

### 3.6 Server tasks and invariants

| Site | Today | Becomes |
|---|---|---|
| a ledger integrity section throws | `ok: false`, the step fails | `check-failed:ledger-integrity:<section>`; the step still fails |
| missing cupo summary (keyless log plus failing step) | the step fails | the unit's key |
| card line merge refused, pieces dropped, folded lines, removed lines | keyless notifications | stay keyless findings: facts about one import |
| «Fixed automatically», «A kind of fix went back to asking» | keyless | stay keyless findings |
| «Holiday calendar changed», «Market sessions changed» | keyless | stay keyless findings |
| `crossCheckHolidays` conflict | 409 to the feeder | the unit's key |

### 3.7 Ingest feeder

| Site | Today | Becomes |
|---|---|---|
| a failed or timed-out step | folded into `ingest:<poll>` | `ingest-unit:<poll>:<unit>` (§2.5) |
| an upstream unit throws, so its dependents are `not_started` | visible only in the run's units | `ingest:<poll>` names them |
| recurring state notices (listed in §2.5) | a keyless notice per run | `ingest-notice:<atom>:<subject>` |
| «USD account not reached» | an ok step detail | a keyed notice |
| Racional detail staged `unopened` | log | a keyed notice |
| a bank login latch vetoes the hourly | a skip on the unit | `bank-login:<bank>` |
| a Fintual withdrawal or sale «pending, compared on a later run» | returns 0 quietly | check at build whether it is bounded; if not, a keyed notice once it is older than its settlement window |
| mails pending past 45 days, a decoder that throws on a pending mail, a cartola pending forever | a step problem every run | the unit's key: it stays open while the step keeps failing |
| run start fails (`exit_code 127` completion) | a failed run | `ingest:<poll>` (unchanged) |
| `reportWithRetry` gives up | log; the server writes the run off as lost | `POST /api/ingest/errors`, plus the lost run's `ingest:<poll>` |
| heartbeat, shape or progress report failures | log | log only (§6): a run that stops heartbeating is written off as lost |
| Python scripts (exit codes only) | step failure | unchanged |

### 3.8 Condition triage worker

| Site | Today | Becomes |
|---|---|---|
| job-level failure | `condition-triage` | unchanged |
| the worker process crashes (`await main()` not guarded) | job lost, one attempt counted | unchanged; also `error:<sig>` through `POST /api/ingest/errors`, a triage-own signature never triaged |
| «review not stored», «branch not removed» | log | log only (§6): cleanup that the next run retries |

### 3.9 Demo

The demo reset, the demo arrivals and the demo market publish keep what they have. The demo's
Activity page shows its generated story. Its errors are Render's logs, and the publish already keys
`demo-market-publish` on the home server.

## 4. Triage for every family

### 4.1 A registry instead of a closed list

`TRIAGE_FAMILIES` (contracts) is two prefixes. `triageFamilyOf`, the switches in `slice.ts` and
`judges.ts`, and the worker's «has no synthesizer yet» skip all assume that list. They become one
registry.

- **Contracts.** `TRIAGE_FAMILY_SPECS`: `{prefix, tier}` for every condition family the server can
  raise. The tier is:
  - `synthetic`: rules, then a reproduction and the model;
  - `rules`: coded rules only, `disclosure: none`;
  - `none`: never triaged, with the reason in the spec.
- **Server.** `conditionTriage/families/<family>.ts`, each exporting `{cutSlice, explain, judge?,
  synthesize?}`. The broker families move there unchanged. `triageFamilyOf` returns the spec, and
  the slice, judge and worker read the registry.
- **Exhaustiveness test.** Every exported condition-key builder (the list in AGENTS.md) has a
  registry entry. A new family cannot be added without a tier. This is how «every family» stays true
  as families grow.

### 4.2 The rules-only path

A family at tier `rules` gets `explain(slice) → FindingDraft | null` and nothing else.

- When a rule decides, the finding is written with `model: "rules"`, the same as the broker rules
  today.
- When no rule decides, the worker writes one `unknown` finding: «No coded rule fits, and this family
  has no synthesizer», with `missing_evidence` naming what a rule would need. That finding is the
  episode's, so the picker does not take it again every morning. It takes it again only when the
  condition is notified again or answered (§1.5 of the triage plan). Without it, a rules-only
  condition would be re-picked daily and use up its 3 attempts.
- **The cap of 5 per job counts only conditions that may reach the model.** Rules-only conditions are
  cheap and local. They are capped at 50 per job and taken first, so a flood of `error:` conditions
  cannot starve the broker families.

### 4.3 Families that are never triaged

The triage plan's «never triaged» list (§5) is replaced by tier `none` in the registry (decision
§8.2):

- `condition-triage`;
- `scheduler-run:condition-triage-pick`;
- an `error:` signature whose `where` is the triage worker. These three would loop.
- `server-down`;
- `db-backup*`.

The other operational families move to `rules` where a rule says more than the message already does.
Otherwise they stay `none`:

| Family | Tier |
|---|---|
| `scheduler-next:*` | `none` |
| `late-document*` | `rules`: was the column's document fetched and refused? |
| `ingest-unreachable` | `rules`: is the service's agent loaded? does its last log line say why? |
| `demo-market-publish` | `none` |

### 4.4 Tier of each family now, and its follow-up

| Family | Tier at the end of this plan | Rules in this plan | Follow-up toward `synthetic` |
|---|---|---|---|
| `broker-balance:`, `broker-holding:` | `synthetic` (holding), `rules` (balance) | as built | the balance synthesizer |
| `grocery-receipt:` | `rules` | §5 | a synthesizer over receipts and card lines (receipt facts are few and shaped like card lines) |
| `error:` | `rules` | the stack's in-repo frames become `code_pointers` on a `code_bug` finding; a `SQLITE_BUSY` class says which job held the write lock, when the job table shows one running | a scrubber for the normalised message (digits are gone already; quoted text and names stay) |
| `ingest-unit:` | `rules` | §5.4: the failed step's structured `failure_class` and the unit's run history, never its `problems` text | the capture scrubber of triage plan §2.6, kind by kind |
| `ingest:` | `rules` | none yet (a crash, a lost run, a unit that threw) | the same scrubber |
| `scheduler-run:`, `cache-warm`, `check-failed:` | `rules` | the last error's class and in-repo frames as `code_pointers` | none needed: code, not data |
| `job-overdue:`, `job-waiting:` | `rules` | the running step and its time limit, from the progress snapshot | none needed |
| `bank-login:` | `none` | the message says what to do | none |
| `mortgage-balance:`, `unemployment-fund*:`, `fintual-goal-*:` | `rules` | the cuota hypotheses of triage plan §5 slice 2 | slice 2 |
| `bank-cupo:`, `bank-balance:` | `rules` | listing lines on file against the open bucket | slice 3 |
| `negative-units:`, `card-history:`, `unexplained-flows:`, `series-identity:`, `pl-identity:`, `cache-canary:`, `checking-anchor:`, `foreign-keys`, `flow-evidence`, `contribution-credit:` | `rules` | pointers only (slice 4) | slice 4 |
| `live-quote:`, `sync:`, `holiday-check:`, `market-sessions:`, `shipment-carrier:`, `config:` | `rules` | the last error's class; the provider's last good day | none needed |
| `ingest-notice:` | `rules` | per notice family | per notice family |

## 5. The first new family: `grocery-receipt:<root>/<dir>`

The worker runs in a worktree with no `cfraser/`, so it cannot open the staged receipt. Everything
the rules read must reach the database through `store.receipt_backlog`. Today it carries only
`state`, `error` (free text), `since` and `last_outcome`. A receipt waiting for its card line is
never stored: the receipt apply rolls back what is not final.

### 5.1 What the backlog report adds

Every new field is optional on the payload. Old payloads still parse, so `schema_version` is not
bumped. The deploy restarts the ingest service whenever `server/contracts` changes, so a new feeder
never meets an old server for long. In that window, a payload with the new fields is refused and
resent at the next run (it is a `read` kind).

- **`failure_code`** (failed documents): a structured reason from a closed list in the contracts:
  `impossible_date`, `no_total`, `no_items`, `unknown_layout`, `text_missing`, `other`.
  - The Python parsers raise typed errors (`grocery_receipt_model.py`), and
    `parse-grocery-receipts.py` writes the code into the staged `ParseErrorRecord`.
  - A record written before the code existed has none, so it is read as `null`: no rule fires.
    Nothing parses the error text.
  - Parser version 6 re-reads every staged receipt once, so the stuck ones get a code at the first
    run after the deploy.
- **`purchased_at`, `paid_amount` (pesos), `chain`, `paid_with`** (waiting documents, once parsed):
  `paid_with` is the payment leg the receipt names (`card`, `other_card`, `cash`, `unknown`), never
  card digits. These come from the parse the feeder already has.
- `store_receipt_backlog_findings` (migration 448) gets the same columns (a new migration), written
  when the finding is notified, so the triage snapshot holds them.

### 5.2 The coded rules

`conditionTriage/families/groceryReceipt.ts`. The slice is the findings row plus, for a waiting
receipt, the card lines of the chain's card account from 10 days before to 10 days after
`purchased_at`, and that card's newest listing read.

| # | When | Finding |
|---|---|---|
| R1 | `state = failed`, `failure_code = impossible_date` | `data_fix`, one by-hand option «Correct the printed date»: write the date as printed into `ocr.corrected.txt` in the staged dir. No action, no proof (§5.3). |
| R2 | `state = failed`, any other code | `unknown`, `missing_evidence`: the code's own sentence (no text, no total, unknown layout), and «remove it from the groceries page if it is no receipt». |
| R3 | waiting, `awaiting_card_line`, and a card line on another day within ±10 days carries exactly `paid_amount` | `data_fix`, by hand: «The printed date is likely misread: the card line of <day> carries the same amount». Evidence: the line (a `row` reference). |
| R4 | waiting, a card line on the same day, amount differs | `unknown`, question q1 «Was part of it paid another way?» (choices: yes, no, the printed total is misread). Evidence: the line and the difference. |
| R5 | waiting, no line, and the card's newest listing read is older than `purchased_at` + 2 days | `transient`, `expect_by` = the newest read's next expected day + 2 (the listing has not caught up). |
| R6 | waiting, no line, listings read past the purchase | `unknown`, question q1 «Was it paid with this card?» (choices: yes, another card, cash). |
| R7 | waiting, `pending_branch` | `unknown`, question «Which branch is this?» Branch learning teaches the map when the person answers on the groceries page. |

R3 and R4 compare amounts in whole pesos, the card line's `amount` against `paid_amount`, with no
tolerance: a grocery card line bills the receipt's total exactly.

### 5.3 By-hand options

A `data_fix` option with no actions is allowed by the contract today (`checkFindingShape` needs an
option, not an action). The client already hides Apply for it (`TriageBlock`: `actions.length > 0`).
Three small changes make it a first-class «by hand» option:

- The option shows a «By hand» label (i18n, both languages).
- A by-hand option never counts toward the ladder (`pattern: null`).
- The finding is confirmed the usual way: the backlog's next read no longer lists the document as
  stuck and resolves the condition.

The alternative is an `unknown` finding with a question (decision §8.6).

### 5.4 The second: `ingest-unit:<poll>:<unit>`

A failed step's report keeps only first lines of its problems, which the rules must not read. So
the step says what its failure is where the error is known, as a structured field.

**The class (`failure_class` on the run report's step, contracts `runs.ts`).** Optional, only on a
failed step, left out when unclassified (the skew rule of `failure`: an older server refuses a
report carrying it, which a deploy restarting server and ingest together keeps short). Two classes,
each with a closed list of kinds; `failure: "latched"` is unchanged beside it.

| Class | Kind | Raised by |
|---|---|---|
| `transient` | `timeout` | a Playwright `TimeoutError` (by its `name`, through the `cause` chain) |
| `transient` | `challenge_token` | Lider BCI's exit 5 (the Turnstile box gave no token, with `solve_bot_check` on), an atom's `exitClasses` |
| `transient` | `min_gap` | the run guard's 30-minute refusal (`runGuard.ts`) |
| `transient` | `form_input` | a sign-in form that did not hold what was typed (Santander's RUT, clave and password checks, Racional's e-mail and password) |
| `needs_owner` | `passkey` | Racional asking for this device's passkey |
| `needs_owner` | `credentials_rejected` | Santander's toast refusing the credentials |
| `needs_owner` | `login_challenge` | Santander's two-step confirmation; Lider BCI's exit 3 (a person has to sign in), an atom's `exitClasses` |

A command reports it through its step result (`ClassifiedStepError` and `noteStepFailure`,
`ingest/src/stepFailure.ts`, at the command's catch sites); several failures of one step merge,
`needs_owner` over unclassified over `transient`, so a step is transient only when every part was.
A step the runner killed at its time limit carries none (`timed_out` says it). Anything else — an
`IngestConnectionError`, an IMAP failure, a decoder that throws, Lider's rejected-login latch (the
`bank-login:` key carries it) — stays unclassified.

**The rules** (`conditionTriage/families/ingestUnit.ts`). The slice is the unit's last 20 recorded
non-dry runs with steps (the poll's runs and its unit runs), each step's label, pass, timeout,
`failure` and `failure_class`. On the latest run where the unit failed loudly, first match wins:

| # | When | Finding |
|---|---|---|
| R2 | a loud failed step is `needs_owner` | `data_fix`, one by-hand option from a fixed table by kind (no personal value) |
| R3 | one step label failed loudly in each of its last 3 recorded runs, spanning at least 2 h, any class | `code_bug`, one option, no code pointer (the report keeps no stack), every run as evidence |
| R1 | every loud failed step is `transient`, the unit failed in fewer than 3 runs in a row, and that run is at most 2 h (hourly) / 26 h (nightly) old — an older one means the unit has not run since (a gate, a skip), and the rule would otherwise repeat every morning | `transient`, `expect_by` = the Chile day of the poll's next slot + 1 h, never before today |

Anything else fires no rule: the «no coded rule fits» finding says the class was missing. A
`transient` finding needs nothing more from the picker: the next passing run resolves the key, and a
key still open past `expect_by` is picked again.

## 6. Only a log, on purpose

| What | Why no condition | What covers it |
|---|---|---|
| a `gracefulShutdown` step failure | the process is exiting; the database may be closed | the next boot; a crash loop is `server-down` |
| `yahooPriceStream` open, frame or close errors | reconnect with backoff; the poll is the fallback | `live-quote:<symbol>`, `scheduler-run:live-quotes:scheduler` |
| Banco Central «no newer series», SBIF backoff | expected: a series publishes late | a stale-series check (§7) |
| ingest heartbeat, shape and progress report failures | bounded: a silent job is lost after 5 min | the lost run's `ingest:<poll>` |
| triage «review not stored», «branch not removed» | cleanup the next run retries | `condition-triage` when a job fails |
| the event-loop stall probe | a performance sample, not a failure | the usage and performance log |
| `trace.ts`, `pageLog.ts`, keep-alive and login fallbacks in ingest | observation; a real failure still throws | the unit's key |
| a single failed live-quote poll, one sync attempt | its own retry or streak decides | `scheduler-run:`, `sync:` streaks |
| demo reset, demo arrivals | the demo's data is generated | Render's logs |

## 7. Follow-ups outside the waves

- **A stale-series check.** A market or rate series that has not advanced in N business days of its
  calendar, whatever the provider says (`stale-series:<series>`).
- **Synthesizers per family**, in the order of §4.4: the broker balance, grocery receipts, then the
  triage plan's slices 2–4.
- **The ingest capture scrubber per kind**, for `ingest-unit:` to reach the model.
- **Flip `CACHE_CANARY_NOTIFIES`** once the home server shows clean nights.

## 8. Decisions (taken 2026-12-18: every recommendation)

1. **Per-unit ingest keys.** `ingest-unit:<poll>:<unit>`, with `ingest:<poll>` kept for crashes,
   lost runs and not-started units, versus one key per poll as today. Recommended: per unit.
2. **«Every family».** A registry entry for every family, with tier `none` allowed and its reason
   written down, versus investigating literally every family. Recommended: the registry.
   `condition-triage`, the triage pick's own failures, triage-worker errors, `server-down` and the
   backups stay `none`.
3. **Error quiet period and cap.** 7 days without recurrence to resolve; at most 20 open `error:`
   conditions, then `error:overflow`. Recommended as stated.
4. **`uncaughtException`.** Record, then exit 1 (recommended: fail fast, launchd restarts), versus
   record and stay up.
5. **`server-down` from the deploy agent**, after 10 minutes without health outside a deploy.
   Recommended. A database that cannot be opened stays a log. Since 2026-12-18 that gap is covered
   from outside the machine: `docs/push-alerts-plan.md` (heartbeat dead-man's switch and phone push).
6. **By-hand options** (`data_fix` with no action, labelled «By hand») for receipt corrections,
   versus `unknown` with a question. Recommended: by hand.
7. **Keyed notices** from ingest steps (`ingest-notice:<atom>:<subject>`) for the recurring state
   notices, versus leaving them keyless. Recommended: keyed.
8. **`scheduler-run` threshold.** 2 consecutive failed runs spanning 15 minutes, with a per-job
   override. Recommended.
9. **Ingest service errors to the server** through `POST /api/ingest/errors`. Recommended.
10. **`live-quote:<symbol>`** only for held or watchlisted symbols, after a whole session of its
    market without a fetch that worked. Recommended.
11. **Cache canary.** Leave `CACHE_CANARY_NOTIFIES` off (only «could not run» becomes
    `check-failed:cache-canary`) until the user flips it. Recommended.

## 9. Waves

Each wave deploys alone and passes the gate. Re-check the next migration number against `main`
before each wave, since others land migrations too (448 is the newest today). None of these waves
renames or removes a route or field, so `API_VERSION` stays. Every new key gets its builder exported
beside its title and a line in AGENTS.md's condition-key list, in the same commit.

**W1: error tracking.** Built 2026-12-18 (migration 449, `runtimeErrors.ts`). The Activity page does
not show the raw sample yet; it is in `runtime_error_signatures`.

- **Builds:** `runtimeErrors.ts` and its migration; `terminalErrorHandler`; the process handlers
  (§2.2); the finish guard; the `runtime-errors-sweep` job; the overflow cap.
- **Tests:**
  - a 500 route records one signature;
  - two different ids on one route make one signature;
  - `SQLITE_BUSY` and a constraint error are separate signatures;
  - one notification while open, with the counter rising;
  - the cap raises `error:overflow`;
  - the sweeper resolves after the quiet period and not before;
  - a hand-resolved signature notifies again on recurrence;
  - a recorder whose write throws does not throw (a stubbed `db.prepare`);
  - 4xx answers record nothing.

**W2: the kernel seam, checks and the queue.**

Built 2026-12-18 (no migration). `job-waiting` and `live-quote` differ from §2.4 and §3.3 as noted there.

- **Builds:** `scheduler-run:<job>` with `failureCondition: "own"`; `cache-warm`; `check-failed:*`;
  the session-edge, usage-flush, job-queue isolation and `globalSyncAll` `finally` fixes; the
  `sync:all` and Fintual-auth sources; `job-overdue`, `job-waiting`; `ingest-unreachable` for every
  kind; `config:bcentral-credentials`; `live-quote:<symbol>`.
- **Tests:**
  - a fake job that throws twice across 15 minutes raises, and the first ok run resolves;
  - an «own» job's failed return raises nothing, but its throw does;
  - an edge that throws is run again on the next tick;
  - a failed flush keeps its samples;
  - one bad queued job does not block the next;
  - an overdue fake job raises, and its completion resolves.

**W3: ingest.**

Built 2026-12-18 (no migration). Departures from §2.5, taken at build:

- A unit passes when it ran steps, none failed loudly, and every step that failed in its latest
  failing record has passed since; a skip is no pass.
- A unit that threw raises no unit key: its crash is `ingest:<poll>`, whose body names it and the
  units not started.
- The notice key is `ingest-notice:<family>:<subject>`: the family, not the step label, stands where
  §2.5 wrote `<atom>`; the step's command names the families it judged.
- `ingest:<poll>` is resolved by any run with units and no unkeyed failure; a passing unit run no
  longer resolves it.
- The Santander statement notice names the card by its contract's last four, else `slide-<n>`; the
  contribuciones notice's subject is the payment's flow id and the `noticed` mark is no longer
  written.
- `login_latch` is an extra optional field of the Santander state. Reports may now carry
  `keyed_notices` and `login_latch`; an older server refuses them (safe: a deploy restarts both).

- **Builds:** `ingest-unit:` keys and the reduced `ingest:<poll>`; keyed notices (contracts field,
  `runStepRecord`, the receiver's raise and resolve); `bank-login:<bank>`; the ingest service
  handlers and `POST /api/ingest/errors`; «USD account not reached» and Racional unopened as keyed
  notices.
- **Tests:**
  - a nightly with two failed units raises two keys and one log;
  - a unit run that passes resolves only its own key;
  - a skip resolves nothing;
  - a runner crash still raises `ingest:nightly` naming the not-started units;
  - an old feeder's report without the new fields parses;
  - a keyed notice that disappears from the atom's next run resolves.

**W4: the triage registry.**

Built 2026-12-18 (`TRIAGE_FAMILY_SPECS`, `families/`, the stack rule). Integration after the waves: `scheduler-run:`, `check-failed:` and `cache-warm` store their thrown error with `raise: false` (`storeConditionError`), which the stack rule reads; the triage worker's own crash is posted to `POST /api/ingest/errors` with `source: condition-triage-worker` (tier none).

- **Builds:** `TRIAGE_FAMILY_SPECS` and `families/`; the broker families moved unchanged; the
  rules-only path and its «no coded rule fits» finding; the cap counting model-bound conditions
  only; the exhaustiveness test; by-hand options in `TriageBlock` (i18n); `error:`,
  `scheduler-run:`, `check-failed:` rules (stack frames as code pointers); docs/condition-triage-plan.md
  §1.5 and §5 updated to point here.
- **Tests:**
  - the picker takes a rules-tier condition without counting it against the 5;
  - a `none` family is never picked;
  - the triage's own keys are `none`;
  - every builder has a spec;
  - a rules finding with no fitting rule is written once per episode.

**W5: `grocery-receipt:`.**

W5a built 2026-12-18 (parser failure codes, backlog fields, migration 450); W5b built 2026-12-18 (the family's slice and rules R1–R7, migration 451 `last_movement_status`).

- **Builds:** the parser failure codes (Python, the staged record, parser version 6), the backlog
  fields and the findings columns, the family's slice and rules R1–R7.
- **Tests:** synthetic receipts and card lines only:
  - each rule on its own fixture;
  - a `null` failure code fires no rule;
  - R3 matches only an exact amount;
  - R5's `expect_by` follows the newest listing read.
- Also in this wave: the ingest-sources.md receipt bullet.

**W6, later and separate:** the stale-series check and the synthesizers of §7, each with its own
plan section when it starts.

### Open after the build

Points the waves recorded and did not close:

- ~~A nightly whose Santander session fails because the login is latched raises both
  `bank-login:santander` and `ingest-unit:nightly:santander-session`.~~ Closed by wave T
  (docs/next-wave-plan.md §2 T3): the step is marked `failure: "latched"`, no loud failure.
- ~~Lider Turnstile: `lider_state.latched` goes null 20 h after the latch, so a block that persists
  raises `bank-login:lider` each night.~~ Closed by wave T: only a run whose Lider outcome is `ok`
  resolves it.
- A unit whose failed step a poll stops running (the hourly's conditional steps) stays open until a
  unit run passes it or it is resolved by hand.
- `racional-detail` judges the crawl's new rows only: the watermark passes an unopened row, so a
  later crawl can end the notice while that row is still unread.
- An `ingest:nightly` opened for a unit's failure before the deploy stays open until the next
  nightly with units and no unkeyed failure.
- A row that breaks `currentJobQueueDecision` fails the whole tick's decision (the per-job isolation
  covers write-off, supersede and dispatch, not the decision).
- `server-down` is not checked while the deploy lock is held (a deploy or a test gate).
- The `paid_with` method table of the grocery backlog duplicates `CHAIN_CARD_RULES`.
- Rules-only volume on the Activity page: up to 50 `rules`-tier findings a day have no grouping yet.
