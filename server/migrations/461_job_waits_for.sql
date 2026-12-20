-- The job a queued job waits for (docs/job-queue-plan.md «Waiting on another job»): the deploy agent
-- queues a commit's deploy as soon as its test gate is granted, waiting on that gate. While the gate
-- is queued or running the deploy is not due (it drains nothing and does not go stale); once the gate
-- is done it is an ordinary deploy; a gate that ends any other way supersedes it. The link stays
-- after both finish (the Activity rail joins them). Finished deploys are joined to the newest earlier
-- gate of their commit, as the agent ran them.

ALTER TABLE jobs ADD COLUMN waits_for INTEGER REFERENCES jobs(id) ON DELETE SET NULL;

UPDATE jobs SET waits_for = (
  SELECT g.id FROM jobs g
  WHERE g.kind = 'deploy.gate' AND g.id < jobs.id
    AND json_extract(g.payload_json, '$.sha') = json_extract(jobs.payload_json, '$.sha')
  ORDER BY g.id DESC LIMIT 1
) WHERE kind = 'deploy' AND status NOT IN ('queued', 'running');
