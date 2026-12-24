/**
 * What `npm start` prints about the running installation, from the server's own activity feed
 * (`GET /api/activity/feed`, the lines the dashboard shows): one line, printed when it changes.
 */
import type { ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";

/** The feed's job kinds as the terminal names them; any other kind shows its slug. */
const JOB_NAMES: Record<string, string> = {
  ingest_nightly: "full sources poll",
  ingest_hourly: "sources poll",
  ingest_mail: "mail poll",
};

export function statusLine(feed: ActivityFeedResponse): string {
  const parts: string[] = [];
  const running = feed.lines.find((l) => l.kind === "job" && l.status === "running");
  if (running?.kind === "job") {
    const name = running.kind_slug === "ingest_unit" && running.subject ? running.subject : (JOB_NAMES[running.kind_slug] ?? running.kind_slug);
    const count = running.step_count ? ` (${running.step_count.done} of ${running.step_count.total} steps)` : "";
    parts.push(`${feed.first_import ? "first import, " : ""}${name} running${running.progress ? `: ${running.progress}` : ""}${count}`);
  } else if (feed.first_import) {
    parts.push("first import not started yet (it waits for the exchange rates, then for the ingest service)");
  } else {
    parts.push("idle, the next run starts on schedule");
  }
  if (feed.mail_first_read) parts.push(`first read of your mail: ${feed.mail_first_read.done} of ${feed.mail_first_read.total} months done`);
  if (feed.queued > 0) parts.push(`${feed.queued} waiting`);
  const condition = feed.lines.find((l) => l.kind === "condition");
  if (condition?.kind === "condition") {
    parts.push(`needs attention (${feed.open_count}): ${condition.title}${feed.open_count > 1 ? `, and ${feed.open_count - 1} more` : ""} (see Activity in the app)`);
  }
  return parts.join("; ");
}
