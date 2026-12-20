import type { ActivityFeedLine, ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";
import { activityRails } from "./activityRail.js";
import { appMessagesAttention } from "./appMessages.js";
import { currentJobQueueDecision } from "./jobQueueExecutor.js";
import { listJobsByStatus, listRecentFinishedJobs, type JobRow } from "./jobQueue.js";
import { jobLinks, jobSubject, jobWaitView } from "./jobQueueView.js";
import { db } from "./db.js";

/** The dashboard feed's height, in lines (the «Flujos» periods beside it). */
export const ACTIVITY_FEED_LINES = 5;

function failedStepsByJob(ids: readonly number[]): Map<number, number | null> {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(`SELECT job_id, failed_steps FROM ingest_runs WHERE job_id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as { job_id: number; failed_steps: number | null }[];
  return new Map(rows.map((r) => [r.job_id, r.failed_steps]));
}

/**
 * The dashboard's activity lines (docs/activity-timeline-plan.md §4): the newest open condition with
 * how many others are open, then the running jobs, the queued ones (oldest first, as the queue runs
 * them) and the latest finished jobs, cut to `cap` lines. The rail is drawn on the lines shown: a
 * link whose other end was cut draws nothing.
 */
export function buildActivityFeed(now: Date, cap = ACTIVITY_FEED_LINES): ActivityFeedResponse {
  const open = appMessagesAttention().open;
  const running = listJobsByStatus("running");
  const queued = listJobsByStatus("queued");
  const decision = currentJobQueueDecision(now);
  const waiting = new Map(decision.waiting.map((w) => [w.job.id, w.reason]));
  const condition = open[0];
  const jobRoom = cap - (condition ? 1 : 0);
  const live = [...running, ...queued];
  const jobs: JobRow[] = [...live, ...listRecentFinishedJobs(cap)].slice(0, Math.max(0, jobRoom));
  const ids = jobs.map((j) => j.id);
  const rail = activityRails(ids, jobLinks(live, waiting), new Set(running.map((j) => j.id)));
  const failed = failedStepsByJob(ids);
  // The condition line sits above the jobs, outside any bracket: its cells are as many empty lanes.
  const lines: ActivityFeedLine[] = condition
    ? [
        {
          kind: "condition",
          key: condition.message.condition_key ?? String(condition.message.id),
          title: condition.message.title,
          since: condition.since,
          more: open.length - 1,
          rail: Array.from({ length: rail.lanes }, () => null),
        },
      ]
    : [];
  jobs.forEach((j, i) => {
    const w = j.status === "queued" ? waiting.get(j.id) : undefined;
    lines.push({
      kind: "job",
      job_id: j.id,
      kind_slug: j.kind.replace(/\./g, "_"),
      status: j.status,
      subject: jobSubject(j),
      progress: j.status === "running" ? j.progress : null,
      waiting: w ? jobWaitView(w) : null,
      at: j.finished_at ?? j.started_at ?? j.created_at,
      failed_steps: failed.get(j.id) ?? null,
      rail: rail.rails[i] ?? [],
    });
  });
  return { lines, lanes: rail.lanes, open_count: open.length, running: running.length, queued: queued.length };
}
