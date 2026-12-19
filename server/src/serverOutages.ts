/**
 * An outage the external heartbeat saw (`POST /api/ingest/server-outages`, docs/push-alerts-plan.md P6):
 * the gap between two healthy answers, where the server or the whole Mac was off, asleep or offline.
 * One keyless `log` under «Other activity», no condition and no push (the healthchecks «down» push is
 * the alert; this is the record). The heartbeat keeps a gap until the server accepted it; a lost answer
 * after the write can log a gap twice, which is a log line, not state.
 */
import type { ServerOutage } from "nw-tracker-contracts/requests/serverOutages";
import { insertAppMessage } from "./appMessages.js";
import { chileMinuteLabel } from "./chileDate.js";

/** The heartbeat's clock may lead the server's by a little; more than this is a wrong instant. */
const FUTURE_SLACK_S = 120;

export const serverOutageTitle = (fromAt: string, toAt: string): string => `Server was unreachable from ${fromAt} to ${toAt}`;

/** Writes the log and returns its id; throws on an instant in the future. */
export function recordServerOutage(outage: ServerOutage, nowMs: number = Date.now()): number {
  if (outage.to_at * 1000 > nowMs + FUTURE_SLACK_S * 1000) throw new Error("to_at is in the future");
  const from = chileMinuteLabel(new Date(outage.from_at * 1000));
  const to = chileMinuteLabel(new Date(outage.to_at * 1000));
  const minutes = Math.round((outage.to_at - outage.from_at) / 60);
  const id = insertAppMessage(
    "log",
    serverOutageTitle(from, to),
    `The heartbeat saw no healthy answer from the server for ${minutes} minutes (Chile time). The server, the Mac, its power or its network was down, asleep or unreachable.`,
    { jobId: null }
  );
  if (id == null) throw new Error("serverOutage: the log was not written");
  return id;
}
