/**
 * How far back the FIRST read of a mail source goes on an installation that asks for its history
 * (`NW_TRACKER_FIRST_READ_HISTORY_DAYS`, set by `npm start`: `start/startPlan.ts`). Unset, every
 * fetcher keeps its usual window on a first read too, which is what an installation run by
 * LaunchAgents does.
 *
 * It reaches only the sources that build accounts and their history: the mailed documents
 * (`mailFetcher.ts`: statements, cartolas, payslips, receipts filed as documents) and the brokers'
 * money mails (`fetch.ts`). The mail streams (`mailCursor.ts`: transfer notices, payment receipts,
 * utility bills, shipments) keep their bootstrap windows: years of notices nothing on file explains
 * would wait in pending and turn into a problem on every run.
 *
 * A source's first read is over once an inbox was read to its end (`recordHistoryRead`), so a read
 * cut short starts again from the same day and takes only what the ledger lacks.
 */
const VAR = "NW_TRACKER_FIRST_READ_HISTORY_DAYS";

/** The days a first read goes back, or null when the installation asks for no history; anything but a whole number of days throws. */
export function firstReadHistoryDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env[VAR]?.trim();
  if (!raw) return null;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1) throw new Error(`${VAR}=${JSON.stringify(raw)}: expected a whole number of days, 1 or more`);
  return days;
}
