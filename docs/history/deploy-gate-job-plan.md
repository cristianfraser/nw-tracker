# The test gate as a queue job (2026-12-12)

Status: **built**. The current rule is `.claude/rules/server-ops.md` «Only a commit that passed the test gate is deployed».

## Why

The deploy agent runs the test gate (`scripts/deploy-gate.sh`) before it enqueues a deploy, so for
the minutes the tests take the Cola on `/panel/activity` reads «0 en curso, 0 en espera» while a
commit is in fact on its way. The gate cannot be a stage of the deploy job: that job holds
`server-restart`, and once it is due nothing of lower priority starts, so ingest runs would wait
for the whole test run.

## Design

A job kind of its own, **`deploy.gate`** («Pruebas»), claimed and run by the deploy agent.

- **Queue rules** (`JOB_KINDS`, `pickNextJobs`): priority 10 (below every other kind), no resource,
  lease 5 min (heartbeat each minute), dedupe key `deploy.gate`, stale 15 min after the agent last
  asked (like a deploy). New kind flag **`starts_when_idle`**: the job starts only when no other job
  runs (the gate takes every core; today's agent rule «not under a running job», now the queue's),
  and holds nothing once running — ingest runs still start beside it. A running gate does count as
  «something runs» for `server-restart`, so a deploy never restarts the server under a test run
  (the agent never has both anyway). A queued gate that waits for a running job says so with a new
  wait reason `busy {held_by}`.
- **Progress**: `jobs.progress` (migration 429), the worker's word on what it is doing now. The
  heartbeat takes an optional body `{progress}` (`jobHeartbeatRequestSchema`); a claim clears it.
  `JobView.progress` carries it for a running job; the Cola shows it after the kind («Pruebas #1555 ·
  server tests»). It is the gate step's name as `scripts/gate.sh` prints it (English, like a run's
  step labels).
- **Agent** (`scripts/server-deploy.sh`), when a commit needs testing and the server is up: enqueue
  `{kind: "deploy.gate", sha}`, claim; not granted → log the wait once and exit (the job stays
  queued, visible with its reason; the next run re-enqueues it, which keeps it fresh). Granted →
  run `deploy-gate.sh` in the background, heartbeat every minute with the last `== …` line of
  `cfraser/deploy-gate.log`, then complete it: `ok` (passed), or failed with the gate's one-line
  outcome (`failed at <step> …` / `could not run: …`). The «Tests failed» and «Tests could not run»
  notifications carry the gate job's id. With the server down the gate runs without the queue, as
  before. The deploy job is enqueued only after the gate job completed `ok`.
- **Retry** in the Cola on a failed or lost gate job queues a new `deploy.gate` for the same commit
  (`enqueued_by: manual`), offered only while it is the agent's newest job (no later gate or deploy:
  an older commit is deployed or superseded, and a gate for it would never be claimed). The agent, which skips a commit whose tests failed (or whose gate could
  not run less than 30 min ago), tests it again when a queued gate job names that commit — the
  in-app form of `scripts/server-deploy.sh --retest`.
- **Lost**: an agent that dies mid-test stops heartbeating; the executor writes the job off as lost
  («Job lost: deploy.gate»), like any claimed job.
- **Interrupted**: an agent that exits mid-test (a signal, an error) stops the gate it started and
  everything under it (`kill_tree` in `on_exit`), so the next run never finds a second gate in the
  same worktree; the job is completed as failed by `on_exit`.

## The deploy queued behind its tests (2026-12-20)

The agent used to queue a commit's deploy only once its gate passed, so the queue never showed the
two together and the Activity rail could not join them. Now the agent queues the deploy right after
its gate is granted, and the server makes it wait for that gate (`jobs.waits_for`, migration 461;
`enqueueClaimedJob` links a deploy to its commit's newest gate while that one is running or done):

- while the gate is queued or running, the deploy waits `after` it («Starts once Tests #N passes;
  dropped if it fails»): not due, so it drains nothing (ingest runs still start beside the gate) and
  never goes stale;
- when the gate passes, the deploy's 15 stale minutes start then, and the agent enqueues it again and
  claims it as before;
- a gate that fails, is lost, cancelled or superseded makes the deploy `orphaned`: the executor
  supersedes it, naming the gate;
- Retry on the failed gate ignores the deploy that waited for it;
- `--skip-tests` after a failed gate, or with a Retry gate still queued, makes a deploy that waits
  for nothing; with the server down nothing is queued.

A deploy of this change is made by the agent before it (the deployed checkout's script), so the first
push after it is the first queued behind its tests.

## Not changed

The gate still runs in its own worktree under `nice`; only a commit that passed is deployed; the
result file `cfraser/.deploy-gate-result` stays the agent's own record.

## Checks

- `jobQueuePolicy.test.ts`: the gate waits while anything runs (`busy`), starts when idle, ingest
  starts beside it, a deploy waits for it.
- `jobQueue.model.test.ts`: the gate as commands (enqueue, claim) and its rule in the model.
- Server routes: heartbeat with progress, enqueue of `deploy.gate`, retry.
- The agent script against a local server and a scratch clone with a stand-in gate command
  (`NW_DEPLOY_GATE_CMD`): queued while a job runs, claimed, progress shown, completed passed and
  failed.
