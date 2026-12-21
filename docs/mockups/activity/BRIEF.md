# Activity page and dashboard activity panel: brief

Mockups only, synthetic data (`data.js`: a Saturday, 2026-12-19 14:22 Chile). Nothing here is real data.

## Asked (2026-12-19)
- Today only the rows under «Daily and hourly polls» open the run graph when expanded. Rows under «Queue», «Needs attention» and «What the polls run» open, but show no graph of what they ran.
- One graph on the whole page at a time: a modal, a drawer or a pinned pane, instead of graphs inside expanded rows.
- A «latest activity» list, which is also what the dashboard's activity panel shows. Today the panel shows a fixed list (open conditions, then the last daily run, the last hourly run and the last deploy). It should show the latest runs of anything: tests running, jobs queued but not started, and so on.

## Today's page (`client/src/pages/panel/ActivityPage.tsx`)
Sections, top to bottom: Needs attention · Daily and hourly polls (one row per poll, graph on expand, «Run now») · Queue (running, waiting, recent jobs, details on expand, «Show more…») · What the polls run (the catalog: each unit's last run, «Run») · Other activity (market sources, messages no job caused).

## What the data allows (no new server work for the basics)
- Every queued, running and recent job, newest first: `GET /api/import-sync/jobs` (`JobView`: kind, status, reason, waiting reason, `progress` for the gate's current step, linked ingest run, messages).
- A job's graph: an ingest job links its run (`ingest_run.id`), and the pipeline pane draws that run. The gate has steps (its `progress`; a step list needs the gate's step log on the server: new).
- A catalog unit's last run is a run id too, so «What the polls run» can open the same graph.
- Open conditions name their job (`job_id`), so a condition can open its job's graph.

## Variants
- `page-a-drawer.html`: one timeline; a click opens the right drawer with the graph.
- `page-b-split.html`: list on the left, a pinned detail pane on the right.
- `page-c-modal.html`: the page keeps its sections; any row opens one modal with the graph.
- `panel.html`: the dashboard feed (desktop rail and phone): «Now» (running and queued), then the latest, conditions on top.
