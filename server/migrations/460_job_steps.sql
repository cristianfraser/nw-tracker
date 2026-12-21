-- A claimed job's step list (docs/history/activity-timeline-plan.md §6): the test gate's checks, each
-- pending, running, passed (with its seconds) or failed, as the deploy agent read them off the gate's
-- log at its last heartbeat. JSON (`jobStepsSchema`, contracts `jobs.ts`); null for a job that
-- reports no steps. Reset when a job is claimed, like `progress`.

ALTER TABLE jobs ADD COLUMN steps_json TEXT;
