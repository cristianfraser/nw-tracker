import type { IngestRunSummary, JobView } from "../../types";
import type { StatusTone } from "../ui/OpenRows";

/** An ingest run's outcome as a status tone (the Activity page's runs, the dashboard's activity feed). */
export function ingestRunStatusTone(run: Pick<IngestRunSummary, "status">): StatusTone {
  if (run.status === "done") return "ok";
  if (run.status === "requested") return "active";
  if (run.status === "failed" || run.status === "lost") return "bad";
  return "muted";
}

/** A queue job's state as a status tone (the Activity page's queue, the dashboard's activity feed). */
export function jobStatusTone(job: Pick<JobView, "status">): StatusTone {
  if (job.status === "done") return "ok";
  if (job.status === "running" || job.status === "queued") return "active";
  if (job.status === "failed" || job.status === "lost") return "bad";
  return "muted";
}
