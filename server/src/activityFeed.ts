import type { ActivityFeedLine, ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";
import { activityRails } from "./activityRail.js";
import { appMessagesAttention } from "./appMessages.js";
import { firstImportPending } from "./firstImport.js";
import { ingestSchedulerEnabled } from "./ingestRunScheduler.js";
import { currentJobQueueDecision } from "./jobQueueExecutor.js";
import { listJobsByStatus, listRecentFinishedJobs, type JobRow } from "./jobQueue.js";
import { mailFirstReadMonths } from "./mailFirstRead.js";
import { ingestRunsByJob, jobLinks, jobStepCount, jobSubjectView, jobWaitView } from "./jobQueueView.js";

/** The most lines the dashboard feed is sent; it shows as many whole lines as its room holds (the «Flujos» periods beside it). */
export const ACTIVITY_FEED_LINES = 10;

/**
 * The dashboard's activity lines (docs/history/activity-timeline-plan.md §4): the newest open condition with
 * how many others are open, then the jobs, newest first by the time each line shows (when it ended,
 * started or arrived): every running and queued job, then the latest finished ones, cut to `cap`
 * lines. The rail is drawn on the lines sent: a link whose other end was cut draws nothing.
 */
export function buildActivityFeed(now: Date, cap = ACTIVITY_FEED_LINES): ActivityFeedResponse {
  const open = appMessagesAttention().open;
  const running = listJobsByStatus("running");
  const queued = listJobsByStatus("queued");
  const decision = currentJobQueueDecision(now);
  const waiting = new Map(decision.waiting.map((w) => [w.job.id, w.reason]));
  // The one raised last: the feed tells what happened, to the second, where «Needs attention» orders by day.
  const newest = open.reduce<string | null>((at, o) => (at == null || o.message.created_at > at ? o.message.created_at : at), null);
  const condition = open.find((o) => o.message.created_at === newest);
  const jobRoom = cap - (condition ? 1 : 0);
  const live = [...running, ...queued];
  const jobs: JobRow[] = [...live, ...listRecentFinishedJobs(cap)]
    .slice(0, Math.max(0, jobRoom))
    .sort((a, b) => Date.parse(lineAt(b)) - Date.parse(lineAt(a)) || b.id - a.id);
  const ids = jobs.map((j) => j.id);
  const rail = activityRails(ids, jobLinks(jobs, waiting), new Set(running.map((j) => j.id)), new Set(queued.map((j) => j.id)));
  const runs = ingestRunsByJob(ids);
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
      ...jobSubjectView(j),
      progress: j.status === "running" ? j.progress : null,
      waiting: w ? jobWaitView(w) : null,
      at: lineAt(j),
      failed_steps: runs.get(j.id)?.failed_steps ?? null,
      step_count: j.status === "running" ? jobStepCount(j, runs.get(j.id)) : null,
      rail: rail.rails[i] ?? [],
    });
  });
  return {
    lines,
    lanes: rail.lanes,
    open_count: open.length,
    running: running.length,
    queued: queued.length,
    // Only where this server schedules the runs: elsewhere no first import is coming.
    first_import: ingestSchedulerEnabled() && firstImportPending(),
    mail_first_read: mailFirstReadMonths(),
  };
}

/** The time a job's line shows: when it ended, else started, else arrived. */
function lineAt(j: JobRow): string {
  return j.finished_at ?? j.started_at ?? j.created_at;
}
