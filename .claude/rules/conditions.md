---
paths:
  - "server/src/appMessages*"
  - "server/src/activity*"
  - "server/src/ingestRunConditions*"
  - "server/src/ingestServiceErrors*"
  - "server/src/runtimeErrors*"
  - "server/src/ledgerIntegrity*"
  - "server/src/contributionCredits*"
  - "server/src/flowsUnexplained*"
  - "server/src/lateDocuments*"
  - "server/src/reminder*"
  - "server/src/schedulerKernel*"
  - "server/src/httpOut*"
  - "server/src/checkFailures*"
  - "server/src/jobQueueConditions*"
  - "server/src/differenceStreak*"
  - "server/src/bankDifferenceNotices*"
  - "server/contracts/src/ingestNotices*"
  - "ingest/src/stepFailure*"
  - "ingest/src/stepResult*"
  - "ingest/src/service/processErrors*"
  - "client/src/components/messages/**"
  - "client/src/pages/panel/ActivityPage.tsx"
---

# Conditions, notifications and the checks that raise them (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why.
> A section named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Messages (`appMessages.ts`, `ActivityPage.tsx`)

- **A notification that reports a condition which can end is open until that condition ends.** It carries a
  `condition_key`, and the code path that sees the condition end resolves that key (`resolveAppMessages`).
- **The key list here is read by a test** (`conditionTriage/families/registry.test.ts`): a new key is added below and
  gets a spec in `TRIAGE_FAMILY_SPECS`. Every backticked word between the two marker phrases is read as a key.

`app_messages.condition_key` names the condition (
`ingest:nightly`, `ingest:hourly`, `ingest:mail`, `ingest-unit:<poll>:<unit>`, `ingest-notice:<family>:<subject>`,
`ingest-unreachable`, `bank-login:<bank>`, `job-overdue:<kind>`, `job-waiting:<kind>`,
`sync:<source>` (`sync:all` is the run itself), `config:bcentral-credentials`, `live-quote:<symbol|pair>`,
`holiday-check:<year>`, `market-sessions:<market>`,
`bank-cupo:<account>:<currency>`, `bank-balance:<account>:<currency>`, `broker-balance:<account>:<currency>`,
`broker-holding:<broker>:<symbol>`, `broker-mail:<broker>:<hash>`, `mortgage-balance:<loan>`,
`mortgage-cuota-ambiguous:<loan>:<cuota>`, `loan-capital-to-confirm:<loan>`,
`mortgage-receipt-waiting:<receipt>`, `mortgage-receipt-to-confirm:<receipt>`, `mortgage-lender-waiting:<lender>:<credit>`,
`mortgage-field-differs:<loan>:<field>`, `mortgage-cuota-day-missing:<loan>`,
`mortgage-agreed-payment-outdated:<loan>`, `mortgage-grace-missing:<loan>`, `mortgage-charged-outside-differs:<loan>`,
`mortgage-fill-stopped:<loan>`,
`fintual-login`, `fintual-goal-shares:<account>`, `fintual-goal-nav:<account>`, `fintual-goal-name:<name>`, `fintual-certificado:<goal id>`, `broker-fund-name:<broker>:<name>`, `broker-fund-name-contradicted:<broker>:<name>`, `pension-transfer:<account>`, `pension-history:<account>`, `pension-pair-contradicted:<movement>`, `retiro-unlisted:<movement>`, `deposit-unlisted:<movement>`, `deposit-line-tie:<movement>`, `card-payment-tie:<account>`, `card-payment-tie:<account>:relisted`, `card-closed-contradicted:<account>`, `broker-lines:<broker>`, `broker-lines:withdrawals`, `broker-lines:sent-back-wires`, `withdrawal-answer:<movement>`, `own-transfer:<account>`, `unemployment-fund:<account>`,
`unemployment-fund-month:<account>`, `unemployment-fund-statements-waiting`, `unemployment-fund-payments-waiting`, `unemployment-fund-withdrawals-differ`, `dj1929-broker:<broker>:<tax year>`, `bank-interest:<tax year>`, `savings-row-kinds:<account>`, `state-bonus:<movement>`,
`late-document:<account>:<kind>:<currency>:<month>`, `late-document-check`, `reminder:<id>`,
`shipment-carrier:<id>`, `grocery-receipt:<root>/<dir>`,
`negative-units:<account>`, `position-opening:<broker>`, `split-notice:<account>:<ex date>`, `cash-opening:<broker>`, `checking-anchor:<account>`, `history-gaps:<account>`, `foreign-keys`, `flow-evidence`,
`card-history:<account>:<month>[:<currency>]`, `card-parts:<account>:<currency>`, `contribution-credit:<afp|afc>:<month>`, `unexplained-flows:<month>`,
`series-identity:<unit>`, `pl-identity:<unit>`, `cache-canary:<unit>`, `check-failed:<check>[:<part>]`, `cache-warm`,
`db-backup`, `db-backup-secondary`, `scheduler-next:<job>`, `scheduler-run:<job>`, `error:<hash>`, `error:overflow`,
`server-down`, `demo-market-publish`, `demo-rebuild`, `condition-triage`
; each builder is exported beside its title).

- **`broker-mail:<broker>:<hash>` is no longer raised**: a broker's unbooked mail is one
  `ingest-notice:broker-mail-review:<broker>` with counts (`ingest/src/brokers/brokerMailReview.ts`), and every broker
  import ends the per-mail ones still open (`brokerMailUnclassified.ts`). Its spec and triage rules stay for those.
- **`ingest-notice:bank-feed-waiting:<feed>` starts the day the document that covers the listing is late**
  (`bankFeedWaiting.ts`) and has no end of being news, unlike a late document: today's figures lack that account.
- **Raised but not listed: `pending-arrival:<id>`** (`pendingArrivals.ts`). It has no triage spec, so listing it above
  fails the test until it gets one.
- **No recovery notification is posted**, except by the two bank checks below. A success is a `log` or nothing.
- **The `bank-cupo:` and `bank-balance:` checks notify quietly** (`bankDifferenceNotices.ts`, the owner's call): nothing
  until the account has differed for some hours (most differences are a late listing), then at most one unread
  notification per account per day and family, none for the difference last notified, one when a notified one ends.
  Their conditions are raised already read wherever none is due, so an open condition is not proof the owner was
  notified.
- **A key has one open notification** (a unique index). Raised again while open, `insertAppMessage` puts the new text on
  that row, unread again, and keeps the old text as a log: never `INSERT` a keyed row elsewhere.
- **One-shot findings carry no key**, and only a notification may carry one: a `log` is never resolved, so
  `insertAppMessage` throws on a keyed one.
- **Resolving by hand means «I know».** A condition raised on each occurrence comes back on the next. A failing sync
  source or scheduled job stays quiet until a new failure streak. A late document or a reminder is never raised again.
  - **One whose raiser states its `facts` comes back only when a fact is added** (`conditionFacts.ts`): the way for a
    standing notice about something that may never be fixed. A fact is one item, whole and worded the same every run:
    text that changes by itself (a count, «since») would raise it again each time. A list too long goes without, never cut.
    Closed, it is in no count, open list or triage; the Activity page lists it below «Needs attention» while it stays true.
- **`bank-login:lider`'s wait for a person pushes to the phone once a Chile day** (`bankLoginPushes`, the owner's call):
  the site asks again at every ended session. The condition and its unread notification are raised each time, and a push
  about another latch that day (a rejected clave) does not count.
- **`history-gaps:<account>` holds every missing stretch of one account** (`historyGapCondition.ts`): bank, card and before
  its first document. It is unread only while a recent month nobody was told of is missing, and
  marked read once only old ones are left. A new kind of gap is a fact there, not a key.
- **A figure a source states against the app's notifies after two reads that differ alike** (`differenceStreak.ts`):
  one read may only be the source running ahead. A new check of that kind uses it.
- **An open condition's text follows its facts** (`raiseConditionOnce` edits it in place, without a new notification), so
  a raiser states what holds now, never «since the last time». `holidayCalendarsApply.ts` posts a new one on purpose.
- **Opening the Activity page marks nothing read.** The unread badge counts notifications both unread and open.

**Messages and jobs**

- **A message a queue job caused names the job** (`app_messages.job_id`). An ingest request names its run's job in a
  header, and the route applies inside `withAppMessageJob`. A writer's own `jobId` wins over that scope.
- **Messages of scheduled jobs and commands run by hand carry no job.** Never attach one by time window or text.
- **Shell scripts write `app_messages` with `sqlite3`** (`server-deploy.sh`, `server-down-check.sh`), sometimes against
  an older schema.

**Pruning**

- **`app_messages` is pruned once per Chile day, only after that day's snapshot**, so every deleted row is still in one.
  An unread finding and an open condition are never pruned. With backups off, nothing is.
- **No run state is read back from a message's title or body.** A run's state is its own row. Only a key's open
  notifications are state. One exception: `holidayCalendarsApply.ts` compares the open body to notify a changed finding.

## Ingest runs (`ingestRunConditions.ts`)

**An ingest run's failures, notices and bank latches are their own conditions.** The run protocol is in
`ingest-protocol.md`.

- **One failure is one notification.** A unit's loud failure is its `ingest-unit:` key. `ingest:<poll>` keeps only what
  is no unit's failure (a crash, a lost run, a unit that threw), and a run whose every failure is a unit's is keyless.
- **A run's report is a log.** Only its failure raises the unread count. A step's keyless `notices` get one notification
  of their own when no run of the last two days said them; what is a condition already, or is only for the record, is
  reported as `logged`, never as a notice.
- **A skipped step is no pass.** A unit's key resolves only once every step that failed has passed since, in any poll:
  one label is one check. A step that judges less in some poll is listed in `LABELS_JUDGING_LESS` (`runUnits.ts`).
- **A unit run never raises or resolves `ingest:<poll>`.** One the server asked for writes no message either: the
  goals' read fails as `sync:fintual`, or `fintual-login` when it needs a sign-in.
- **A keyed notice resolves by family, not step label.** A command reports the families it judged even with nothing to
  list (`reportKeyedNotices`), with `scopes` when it saw only some subjects. A command that did not judge says nothing.
- **A notice subject is a slug, never an amount or free text**, built with `ingestNoticeSubject`, which never throws: a
  notice must not fail the import that reports it.
- **A step that failed on a latched login is `latched`, not a loud failure**: `bank-login:` carries it.
- **`failure_class` comes from the error's class, a typed throw or an exit status, never from message text**
  (`stepFailure.ts`). Only the triage reads it, and `fintualGoalsRead.ts` for `fintual-login`.
- **A dry run raises and resolves nothing.**
- **A source the installation switched off raises nothing and its open keys end** (`sourceSwitches.ts`): `bank-login:`
  of that bank, a unit's key whose failed steps are now left out by the switch, `sync:fintual`, `fintual-login`. The switches come from
  ingest only (ingest-sources.md, «Setup and the source switches»).

## Errors, scheduler and jobs

**Server errors are conditions** (`runtimeErrors.ts`, `ingestServiceErrors.ts`)

- One open `error:` per signature: route pattern (never the URL), error class, and the message with ids, numbers and
  quoted text removed. The raw sample stays in `runtime_error_signatures` only.
- A 4xx answer is not an error. The recorder never throws. The server's own errors are not recorded on the demo or
  under Vitest.
- A boot crash before the database opens is not recorded.
- A condition's own thrown error is kept with `storeConditionError`, which raises no `error:` of its own.

**Scheduler and outbound bounds** (`schedulerKernel.ts`, `httpOut.ts`)

- A job that keys its own failures declares `failureCondition: "own"`, so a `failed` return is not counted twice.
  A throw always counts.
- Raising and resolving never throw out of the kernel (`raiseConditionOnceLogged`, `resolveAppMessagesLogged`).
- Third-party calls go through `fetchOut`, which bounds each one.

**A check that could not run** (`checkFailures.ts`)

- `check-failed:` ends on that check's next run that completes, whatever it finds. `late-document-check` is separate.

**Stuck jobs** (`jobQueueConditions.ts`)

- A job kind with no `JOB_OVERDUE_AFTER_MS` entry is never overdue (deploy, test gate and triage, on purpose).
- The jobs already raised for are held in memory, so after a restart a hand-resolved one is raised once more.

## The nightly checks

**Ledger integrity check** (`ledgerIntegrity.ts`, docs/invariants.md)

- **A finding never fails the step**: it is history. A section that throws fails it, keeps its own keys untouched,
  raises `check-failed:ledger-integrity:<section>`, and the others still settle.
- **A new section lists its key prefixes in `SECTIONS`**, or nothing resolves them. A case it cannot judge goes in
  `held`, neither raised nor resolved.
- **`broker-lines:` counts only recent lines** (`LATE_DOCUMENT_RECENT_DAYS`): older ones may have no document left to
  bring, and one closed by hand would open again every night. The deposits reconciliation page lists them all. A side
  that may still arrive waits for the income filter's own window first, and a withdrawal also for the documents of every
  checking account to cover it: its recent days count from the day the last of them would be late. A credit that names nobody and fits neither a withdrawal nor a wire to a fund raises nothing: it cannot be told from income.
- **`withdrawal-answer:<movement>` is raised once per answer lost**, whatever its age, outside `SECTIONS`: that loop would
  open one closed by hand again every night. `flow_withdrawal_answers.state` remembers that it was said.
- **`deposit-line-tie:<movement>` has two sources** (`settleDepositTieConditions`): whoever settles its keys judges both, or
  it ends the other's. Outside `SECTIONS` for the same reason. A matcher's deposit is asked for only once no other line
  of its days can come.
- **`own-transfer:<account>` waits for the other account's statement**, or for the day it is late, and counts recent lines
  as above. With the owner's RUT unknown its open conditions are held: a line that prints it then names nobody. On the
  term-deposit account it counts the openings and payouts with no checking line.
- **Not checked on purpose:** option units (signed), a contribution credit's amount (netted with commissions), and the
  owed walk against the printed saldo (no stored figure is proven to equal it).

**Late documents** (`lateDocuments.ts`)

- One notification per column and month, remembered in `late_document_notifications`.
- A column or month that left the coverage stays open until resolved by hand: nothing says the document arrived.
- A card that stopped billing (`cardStoppedBilling`) still expects the one month after its last statement, until the
  check's window passes: a card whose first statement goes missing reads as stopped before that statement is late.
  A month closed because the card read as stopped is raised again if the card bills.

**Reminders** (`reminders.ts`, `reminderChecks.ts`)

- Add, list and remove them with `npm run reminder -w nw-tracker-server` (report-first).
- A reminder's check is one of a closed coded list. Its free text is never read.
- A check that throws still raises the reminder.
