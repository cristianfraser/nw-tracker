---
paths:
  - "ingest/src/service/**"
  - "ingest/src/runner/**"
  - "ingest/src/serverApi.ts"
  - "ingest/src/stagedFiles.ts"
  - "server/src/ingest*"
  - "server/src/jobQueue*"
  - "server/src/jobClaims.ts"
  - "server/src/routes/ingest.ts"
  - "server/contracts/src/**"
---

# Ingest protocol (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Ingest API (plan in `docs/ingest-split-plan.md`)

**The envelope and kinds** (`server/contracts`, `ingestReceiver.ts`, `routes/ingest.ts`)

- **The server is the only database writer.** `ingest/` reads the outside world and sends what it read. An ingest
  command never opens the database: work on the server's own data is a server task.
- **A kind says what the data means, never which bank printed it.** Bank decoding stays in the feeder.
- **One `schema_version` per kind.** A change old payloads would not satisfy bumps it.
- **A handler must hold each currency code to `currencies`** (`ingestCurrencies.ts`), since the contracts accept any
  code. A refusal is a 422, never a 500. Accepted gap: `payment.processor_receipts` stores codes unchecked.
- **Choose `ref: document` only for an immutable document.** The same payload again answers `duplicate` and runs
  nothing, another payload under the ref is a `conflict`. A result with `retry: true` is not stored, so it runs again.
  Rows a resend must restate identically go through `storeOnce`.
- **A rate series the install has not loaded is a 409 `series_not_synced`** (`SeriesNotSyncedError`), never a 500: the
  feeder keeps the document staged and passes (`ingestWaitingFor`). A public site a handler's `prepare` reads rates from
  and that is down answers the same (`SeriesSourceDownError`); a feeder that keeps nothing staged, as AFP UNO's, fails its
  step with that text and reads again the next night.
- **A card or account not on file yet is a 422 `undeclared_account`**, never a 500: its statement or cartola creates it.
  A poll tries a bank session's import again once, after those documents (`importBankFeeds`), **under the same label**:
  a second label would leave a failure no later pass covers. What is still not known waits staged and is no failed step;
  waiting past a month's documents it is a notice (`bankFeedWaiting.ts`).
- **A disagreement is an `IngestConflict`:** everything rolls back and the feeder gets an answer, never a 500.
  Handlers never pick the status.
- **A dry run is only the envelope's `dry_run`**, never a payload flag: the handler runs and is rolled back.
  Network work goes in the handler's `prepare`, before the transaction, and must write nothing on a dry run.
- **A document re-syncs the expense deposit links unless its kind may skip it and it logged writes of
  `TABLES_LINK_SYNC_NEVER_READS` alone** (`expenseLinkSync.ts`): the sync builds every expense line. The log shows no
  write of an unlogged table, so a kind joins `KINDS_THAT_MAY_SKIP_LINK_SYNC` only if its handler writes none the sync reads.

**Access** (`ingestAuth.ts`, `server/contracts/src/access.ts`)

- **Local connections only, by the socket's address, never `req.ip` or a proxy header.** A forwarded request counts
  as remote. `INGEST_TOKEN` adds a required bearer token. `INGEST_ALLOW_REMOTE=1` is refused without a token.
- **The demo refuses all ingest.**
- **Restart both the server and the service after changing `INGEST_TOKEN`:** each reads it once, at start.
- **The same rule guards `/api/jobs` and the whole ingest service.** The service listens on 127.0.0.1 and never
  allows remote.

**Resends** (`server/contracts/src/client.ts`)

- **Every kind and task must be safe to receive twice.** The client resends a request the server never answered. A
  `document` kind then answers `duplicate`, but a `read` kind or a task runs again.
- **Only connection failures are resent, never an HTTP answer.** The client sets no timeout of its own, so a handler
  slower than Node's fetch default (300 s for headers) also counts as unanswered.

**Run protocol** (`ingestRunScheduler.ts`, `ingestRunPolicy.ts`, `ingestRuns.ts`, `ingest/src/service/`)

- **The server decides when and what to run**, reading the wall clock every tick: timers stall while the machine sleeps.
- **Only the primary schedules.** `INGEST_SCHEDULER_ENABLED=1` goes in the installed server plist
  (`ingest/switch-schedule.sh to-server`) and in the environment `npm start` gives its own server, never the root
  `.env` or `config.ts`'s default: a second scheduler runs every bank read twice.
  «Run now» is refused where it is off.
- **A retried slot keeps its run id.** The service answers for a run it is running or has run instead of starting it
  again, and the server reads both as started. That memory is per service process.
- **A report is accepted for a `not_started` or `lost` run:** the service may have taken a request whose answer was
  lost, and the work did happen.
- **The service stays free whatever a run does.** A `current` run left set answers every later request «busy».
- **The mail probe runs in a child process**, so an IMAP socket error or hang never reaches the service.
- **A run's report and request are strict schemas.** A new field is optional and left out when empty: the other side,
  if older, refuses a key it does not know, and a refused report is retried and then lost.
- **A command run by hand reports itself too** (`ingest/src/handRun/`, `POST /api/ingest/runs/hand`): every atom's tsx
  script loads the preload, which does nothing under the runner. The server settles its keyed notices as a run's and
  stores its switches; it raises and resolves no `ingest:<poll>` and no unit's key, and is no row of `ingest_runs`. So
  **a state someone should know about is a keyed notice, never only a step problem**: a problem of a hand run is read by
  whoever ran it and by nobody else. A dry run reports nothing, one without the `--apply` its atom has included.
  - A hand run consults the source switches as `runAtom` does and is left out when its source is off;
    `-- --force-source` runs it that once. The Python scripts have no preload: by hand they report nothing.
  - A new atom script needs the preload in `ingest/package.json` (a test holds it).
- **A step label is stored state.** A poll's failed labels are compared with the previous poll's, so a rename in code
  never changes a label.
- **A unit id is stored too** (run rows, job payloads, condition keys). A queued unit job whose unit is gone is dropped,
  and `parseIngestUnitConditionKey` throws on its key. A stored job naming a unit this version does not know is still
  listed, by its id (`unknownUnitOfJob`): after a rollback a throw there took the whole jobs page down.
- **A step left out is a skip with its reason (`StepRunner.skip`), never a passed step:** a skip must not resolve an
  open failure. An import that ran and found nothing staged is a pass.
- **Gates read a step's structured result, never its output.** In lanes, a gate takes the value returned by a unit it
  waits for, never a shared variable.
- **One browser window at a time by default.** Turn on `NW_TRACKER_PARALLEL_BANK_SESSIONS` only after a supervised
  trial. With `NW_TRACKER_PARALLEL_LANES` off, units run one after another. Gates
  are read once, at service start.
- **Parallel steps share files.** A state file two steps of one run can write goes under `withFileLockSync`. Files
  without it (`.cartola-pending.json`, `.lider-runner-state.json`) are safe only while one writer touches them.
- **The inbox imports run beside no pairer's or settle task's send.** Only a unit that starts with the run (shipments,
  carriers, AFP UNO) may send meanwhile, so a new sending unit must be placed before or after them.
- **A manual run skips the preventive guards, never a rejected login.** It skips the minimum gaps, the daily-slot
  clearance and Lider's Turnstile latch, but keeps a rejected clave, a confirmation step or Lider's wait for a person. It passes
  `--min-interval=0`, never `--force`, which also downloads documents again.
- **A manual run is marked in the job payload (`manual: true`), never read from the reason text.**
- **A unit run is its own run kind (`unit`)**, so queries by a poll's kind do not count it: it answers no slot. The
  bank state is read from every kind. One the server asks for (the goals) is not marked manual.
- **Which conditions a run raises and resolves is in `conditions.md`.**

**The job queue** (`jobQueue.ts`, `jobQueuePolicy.ts`, `jobQueueExecutor.ts`, `jobClaims.ts`)

- **Every long job of the primary is a `jobs` row, excluded by the resources it holds, never by clock windows.** A job
  whose resources are held waits instead of being skipped.
- **What may start is decided in `pickNextJobs`.** The executor and the claim endpoint act on it.
- **A job silent past its lease is lost and holds nothing.** A late heartbeat is refused, since another job (a deploy
  included) may have started. A late report is still taken.
- **A release is not an attempt:** a busy or silent service gets the job back in the queue.

**Server tasks** (`server/contracts/src/tasks.ts`, `server/src/ingestTasks.ts`)

- **`cc_bank_cupo_check` ignores `dry_run`:** it writes its log and notifications anyway, so the dry polls do not call
  it. A new task that writes must roll back on `dry_run`.
