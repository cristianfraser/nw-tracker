# Demo ingest history in the real poll's shape

Status: **built** (6b8988053, 2026-12-02).

The demo's generated ingest runs (`server/src/demoData/ingestHistory.ts`) use their own small
unit tables (`DEMO_NIGHTLY_UNITS` / `DEMO_HOURLY_UNITS`), so the Activity page's run pipeline
on the demo shows only a few of the real poll's units, and «Feeds» reads «Idle: Imports» on most
hours. Goal: the demo's runs carry the real poll's units, stages and waits; every unit the demo
does not simulate is drawn as skipped with a reason; the units the demo has a story for run, or
skip for the reason the real runner would.

## Phase A — one unit table, shared

1. **Move the poll's unit tables into the contracts.** `DAILY_POLL_UNITS` (`ingest/src/runner/dailyPoll.ts`)
   and `HOURLY_POLL_UNITS` (`hourlyPoll.ts`) move to `server/contracts/src/runUnits.ts` (exported
   from the contracts index and as a subpath like the others), each entry gaining its `after`
   (unit ids it waits for, as the runner declares them today: read each `plan.unit(id, after, …)`
   call; `statement-json` waits for every other daily unit, listed explicitly).
   Plain data: `{ label, stage, after }`, typed with `IngestRunStage`.
2. **The runners keep their declarations but cannot drift from the table.** `LanePlan.unit(id, after, run)`
   throws (always, whether or not the run's units are being recorded — today the table is only
   passed when `o.units` is set) when the ids of `after` differ from the table entry's `after`
   (as a set), or the id is not in the table. The existing `lanes.test.ts` checks on stages keep
   working. Runner behaviour does not change.
3. **The demo writes every unit of the real table.** `DEMO_NIGHTLY_UNITS` / `DEMO_HOURLY_UNITS`
   go; `demoRunShape(kind, steps, skipped)` takes the real table and, per unit, the steps the demo
   simulates (the demo's existing step labels, regrouped under the real unit that runs them — e.g.
   «Transfer mails» under `transfers`, «CC bank cupo check» under `card-checks`). Every unit with
   no simulated step and no skip of its own gets one skip `{label: <unit label>, reason: "not
   simulated on the demo"}`, so it is drawn dashed with that reason instead of vanishing. Keep the
   «throws on an unknown unit» rule. Units are written in the table's key order; the
   table's key order is the runner's declaration order (reorder the moved tables to match — e.g.
   hourly `shipments` is declared 9th). A test passes every generated run of the Vitest person's
   history through `buildIngestRunPipeline` (not just the tables), replacing the table check in
   `server/src/ingestRunPipeline.test.ts`.

## Phase B — what the demo can tell

Each item replaces some of Phase A's «not simulated» skips with the real runner's step labels or
skip reasons (read them from `ingest/src/runner/atoms.ts`, `molecules.ts`, `hourlyPoll.ts`,
`dailyPoll.ts`, `liderState.ts`; never invent a label the real runner does not write).

1. **Lider BCI** (the demo has a BCI card): the hourly `lider-fetch` unit runs the real hourly
   Lider fetch step every hour the server would ask, and at hours `decideLiderPoll({now, state:
   null})` (`server/src/ingestRunPolicy.ts`) answers `{skip}` it records that reason — the same
   pattern as `demoSkipReason` for Santander (throw if the policy would ask where the demo skips).
   `lider-import`: its import step when the fetch ran, else the real skip «no Lider BCI listing was
   read this hour». The nightly's Lider units run their steps.
2. **Imports with nothing staged** record the real runner's skips for the steps that found nothing
   (the inbox, the broker / Fintual mails …) with its reasons, so «Imports» reads skipped, not idle.

Not in scope (offered afterwards): shipments (Shipment check run, Track shipments skipped) and the
daily-only units' own skip reasons (AFP UNO, AFC, payslips, MetLife, Racional, Apple); Phase A's
«not simulated on the demo» covers them, and the nightly steps the demo already writes stay.

**Seeded draws.** The history is per-day seeded and every `step(r, …)` draws: new steps take their
draws from a separate stream (or after every existing draw), so the days with a login failure, the
mail-step failure and the last day's 09:30 notice do not move.

## Checks

Delete `server/data/nw-tracker.test.db` first (the Vitest base is never rebuilt on its own, so a
stale one would not run the new generator), then `cd server && npm run test`, `npm run test -w nw-tracker-ingest`, `npm run check:conventions`,
client typecheck. Regenerate a demo DB (`NW_TRACKER_TEST_DB=<abs path> npx tsx
scripts/generate-demo-data.ts --market-asset` from `server/`) and look at the 21:30 hourly and a
22:00 nightly on `/panel/activity`.
