-- What a running job's worker says it is doing now (the deploy agent's test gate: its step), set by
-- its heartbeat and cleared by a claim (docs/history/deploy-gate-job-plan.md).
ALTER TABLE jobs ADD COLUMN progress TEXT;
