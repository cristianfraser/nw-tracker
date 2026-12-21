# Activity timeline, one drawer, and the dashboard feed with a linked rail

Status: **built** 2026-12-20 (1df292e6d, then 981ed0939 the checklists, f38463dc4 the feed's lines, 14d125b25 the deploy queued behind its tests). The current rules are `.claude/rules/client-ui.md` «Activity on the dashboard» and `ingest-protocol.md` «The job queue».

Mockups: `docs/mockups/activity/` — page A (`page-a-drawer.html`) and the panel's «Now + latest» with the R2 rail (`panel-rail.html`), picked 2026-12-20.

## Why

- On `/panel/activity` only the poll rows open a run graph. Queue rows, «Needs attention» rows and «What the polls run» rows open without one, though each of them names a run.
- Graphs open inside their rows, so several can be open at once, each in a different place.
- The dashboard's activity feed is a fixed list: open conditions, then the last daily run, the last hourly run and the last deploy. It says nothing about tests running, or a deploy waiting for them.

## What changes

### 1. One drawer for the whole page

- A side drawer on the right (a full-screen sheet on a phone) shows one thing at a time: a job or a run.
- Its state is in the URL: `?job=<id>` or `?run=<id>[&unit=<id>]`. So a link from the dashboard, a condition or a notification opens it, and Back closes it. The old `#job-<id>` hash opens the same drawer.
- A job shows its header facts and its Cancel / Retry. Below that comes its run graph when it is an ingest job (`ingest_run.id`), then its messages.
- A run shows its graph. With `unit`, that unit is the selected job in the graph, so its steps show under it.
- The pipeline pane takes a run id and reads its bar from the pipeline payload (`p.run`), so anything that knows a run id can open it.

### 2. The page: one timeline instead of the queue list

From the top:

- **Needs attention:** unchanged. A condition's «job #n» link opens the drawer.
- **Auto fixes:** unchanged.
- **Polls:** one compact line per poll (last run, outcome, next slot, Run now). The line opens the drawer on its latest run; nothing expands in place.
- **Activity:** two parts.
  - «Now»: running jobs, then queued ones, with the wait reason, the gate's step, and the rail (§3).
  - «Latest»: finished jobs grouped by Chile day, newest first, with «Show more…».

  Every line opens the drawer on its job. This replaces the queue list (`JobQueuePanel`).
- **What the polls run:** each unit is one line (last run, outcome, stage, Run). The line opens the drawer on the unit's last run with that unit selected. A unit that never ran opens nothing.
- **Other activity:** unchanged.

### 3. The linked rail (R2)

- A queued job that waits for another listed job is linked to it. The jobs that wait name the one they wait for, in `JobView.waiting`: `held_by` for `resource`, `exclusive` and `busy`, `for_job` for `draining`.
- A deploy is also linked to the test gate it waits for (`jobs.waits_for`, migration 461), in any state: the deploy agent queues the deploy as soon as its gate is granted, so the pair shows queued behind running tests («after Tests»), and a finished pair stays joined.
- Time waits (`not_before`) never link. «Latest» draws its rail within each day (`recent_rail`); the page's two parts share one lane count, so their dots line up.
- Linked jobs form components. A component with two or more listed lines is drawn as a bracket in a lane to the left of the status dots:
  - `start` on its first line and `end` on its last.
  - `tap` on a member between them.
  - `pass` on an unlinked line it spans.
- Lines keep their natural order. Two components whose spans overlap take two lanes, assigned greedily by start.
- A lane is 3 px: a 1.5 px stroke and an arm to the dot.
- The bracket is the accent colour while a member runs, the queued (warning) colour while one waits, else a neutral grey (`done`).
- The server computes the lanes (`activityRail.ts`, pure) and sends them per line. The client only draws them.

### 4. The dashboard feed: «Now + latest»

- A new `GET /api/activity/feed` (`activityFeed.ts`) builds the panel's lines, at most 10:
  1. One condition line on top: the newest open condition, plus the count of the others.
  2. Then the jobs, newest first by the time each line shows (`at`): every running and queued job, then the latest finished ones, up to the cap.
- The panel takes the «Flujos» periods' height and shows as many whole lines as it holds (a line that would be cut wraps into a clipped second column); under the periods it is about five lines high. A finished job's dot and words are dimmed until the panel is hovered.
- The rail is computed on the cut list: a link whose other end was cut is dropped.
- Each job line carries:
  - `job_id`, `kind_slug` and `status`
  - `subject`: the commit's 7 characters for a gate or deploy, the unit's label for a unit run
  - `progress`: the gate's step
  - `waiting`
  - `at`: when it finished, started or was queued (the panel shows it, small, over the name)
  - `failed_steps`
  - its rail cells
- With nothing open, running or queued, the feed is the latest finished jobs.
- The panel words its lines in short forms («after Tests», «07:40», the end time) and draws the rail. A line links to `/panel/activity?job=<id>`, and the condition line to the page's top.
- On the phone the banner stays, and it also names running work («Tests running · 1 open»).
- The feed polls every 5 s while anything runs or waits, else every 30 s, like the queue.

### 5. `JobView.subject`

The queue's job view gains `subject` (as in §4), so the page's lines name the commit or the unit too.

## 6. Job checklists: the gate's checks and the deploy's steps

The drawer of a test gate or a deploy shows its step list, each passed (with its time), running,
failed, stopped (the job ended while it ran) or still to come, and its timeline line a «10/11».

- `scripts/gate.sh` prints its plan first (`gate: planned <name>`, one line per step). The deploy
  agent's `gate_steps` (`scripts/server-deploy.sh`) reads the plan and each step's start, pass and
  failure off the gate log into the list; the deploy has six named steps (`DEPLOY_STEPS`: snapshot,
  fast-forward, install and build, migrations and instruments, restart, health check), advanced by
  `deploy_step` and closed by `deploy_steps_end`.
- The heartbeat carries `steps` (`jobStepsSchema`, contracts `jobs.ts`) beside `progress`; the agent
  sends one last heartbeat with the final list before completing. A server that refuses the field
  gets the heartbeat again without it, so a job's lease never lapses over it.
- `jobs.steps_json` (migration 460) keeps the last list, reset at claim. `JobView.steps` and
  `step_count` serve it; a step still running once the job ended is `stopped`.

## Ingest runs in flight

The ingest service already sends a running poll's planned units at its start and its progress as
units settle (`POST /api/ingest/runs/:id/shape` and `/progress`), so the drawer draws the poll's
graph live, each unit pending, running or settled. The job's line counts the same thing:
`JobView.step_count` (and the feed line's) is the run's units settled of those planned while it is
in flight (`ingestRunsByJob`, `jobStepCount`), where a gate or a deploy counts its steps done
(passed or failed) of all. The timeline line, the dashboard feed and the phone banner show it
beside the step («server tests · 10/11», «3/13»).

## Files

- Server:
  - `server/src/activityRail.ts` (+ test)
  - `server/src/activityFeed.ts` (+ test)
  - `jobQueueView.ts` (subject, and the rail for «Now» in the queue payload)
  - `routes/sync.ts` (`GET /api/activity/feed`)
  - contracts `dto/sync.ts`
- Client:
  - `pages/panel/ActivityPage.tsx`
  - `components/activity/ActivityDrawer.tsx`, `ActivityTimeline.tsx`, `ActivityRail.tsx` (rail cells, shared with the dashboard)
  - `IngestRunPipelinePane.tsx` (takes a run id and an initial unit)
  - `IngestRunsPanel.tsx`, `IngestCatalogPanel.tsx` (lines open the drawer)
  - `components/dashboard/DashboardActivity.tsx`, `dashboardActivityRows.ts` (gone: the server builds the lines)
  - `master.json`
