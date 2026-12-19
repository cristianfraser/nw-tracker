import type {
  AppMessagesAttentionResponse,
  IngestPollKind,
  IngestRunStatus,
  IngestRunsStatusResponse,
  JobQueueResponse,
  JobStatus,
} from "./types";

/** At most this many lines in the dashboard's activity feed (the height of the «Flujos» periods). */
export const ACTIVITY_FEED_ROWS = 5;

/** One line of the dashboard's activity feed. */
export type ActivityFeedRow =
  | { kind: "condition"; key: string; title: string; since: string }
  | { kind: "run"; key: string; poll: IngestPollKind; status: IngestRunStatus; at: string | null }
  | { kind: "deploy"; key: string; status: JobStatus; at: string | null };

/**
 * The feed's lines, picked from the Activity page's own payloads (no figure derived): every open
 * condition first, newest first as the server lists them, then the latest run of each poll and the
 * newest deploy job (by the queue's own order); a poll that never ran and a queue with no deploy
 * have no line. Cut to `cap` lines.
 */
export function activityFeedRows(
  attention: Pick<AppMessagesAttentionResponse, "open"> | undefined,
  runs: Pick<IngestRunsStatusResponse, "kinds"> | undefined,
  jobs: Pick<JobQueueResponse, "running" | "queued" | "recent" | "order"> | undefined,
  cap = ACTIVITY_FEED_ROWS
): ActivityFeedRow[] {
  const rows: ActivityFeedRow[] = [];
  for (const c of attention?.open ?? []) {
    rows.push({
      kind: "condition",
      key: `condition:${c.message.condition_key ?? c.message.id}`,
      title: c.message.title,
      since: c.since,
    });
  }
  for (const k of runs?.kinds ?? []) {
    if (!k.latest) continue;
    rows.push({
      kind: "run",
      key: `run:${k.kind}`,
      poll: k.kind,
      status: k.latest.status,
      at: k.latest.finished_at ?? k.latest.requested_at,
    });
  }
  if (jobs) {
    const byId = new Map([...jobs.running, ...jobs.queued, ...jobs.recent].map((j) => [j.id, j]));
    const deploy = jobs.order.map((id) => byId.get(id)).find((j) => j?.kind_slug === "deploy");
    if (deploy) {
      rows.push({
        kind: "deploy",
        key: "deploy",
        status: deploy.status,
        at: deploy.finished_at ?? deploy.started_at ?? deploy.created_at,
      });
    }
  }
  return rows.slice(0, cap);
}
