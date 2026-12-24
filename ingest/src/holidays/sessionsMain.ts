/**
 * Read the exchanges' sessions and send them as one `calendar.sessions`
 * (`python/market_sessions.py`, the exchange_calendars library; docs/history/market-data-model-plan.md).
 * It runs after the holidays (`fetchMain.ts`): the server holds the NYSE's closed weekdays to its
 * holidays on file.
 *
 *   npm run fetch:market-sessions -w nw-tracker-ingest           # nightly; reads at most once a week
 *   … -- --force                                                 # read now whatever the last read was
 *   … -- --dry-run                                               # read, then the server applies and rolls back
 *
 * The last read is `sessions_read_at` in `cfraser/.holiday-calendars-state.json`. A Python
 * environment without the library fails this step alone, with the command that installs it.
 */
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { marketSessionsKind, type MarketCalendar, type MarketSessionsApplyDetails } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { FROM_YEAR, READ_EVERY_DAYS, YEARS_AHEAD, readCalendarState, readWithinDays, runLibraryScript, writeCalendarState } from "./libraryRead.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

/** The exchanges whose sessions are read (a calendar no market uses is listed by the server, never stored). */
const SESSION_CALENDARS = ["XNYS", "XLON", "XKRX", "XTKS", "XHKG"] as const;

async function readSessions(throughYear: number): Promise<{ library_version: string; calendars: MarketCalendar[] }> {
  const stdout = await runLibraryScript("market_sessions.py", "exchange_calendars", [`--from=${FROM_YEAR}-01-01`, `--through=${throughYear}-12-31`, ...SESSION_CALENDARS], ["-W", "ignore"]);
  // json-ok: stdout of our own market_sessions.py; the client validates the payload before sending
  return JSON.parse(stdout) as { library_version: string; calendars: MarketCalendar[] };
}

async function main(): Promise<number> {
  const now = new Date();
  const state = readCalendarState();
  if (!force && readWithinDays(state.sessions_read_at, now)) {
    log(`read ${state.sessions_read_at}: less than ${READ_EVERY_DAYS} days ago`);
    reportStepResult({ nothing_to_do: `read less than ${READ_EVERY_DAYS} days ago` });
    return 0;
  }
  const readAt = now.toISOString();
  const sessions = await readSessions(Number(chileDayOf(now).slice(0, 4)) + YEARS_AHEAD);
  try {
    const sent = await ingestClient().send(
      marketSessionsKind,
      { read_at: readAt, library_version: sessions.library_version, calendars: sessions.calendars },
      { channel: "api", ref: `sessions|${readAt}` },
      { dryRun }
    );
    const s = sent.details as MarketSessionsApplyDetails | undefined;
    log(
      `sessions ${sessions.library_version}: ${sent.status}${dryRun ? " (dry run: rolled back)" : ""}; changed ${s?.changes.map((c) => `${c.market} +${c.added.length} -${c.removed.length} ~${c.retimed.length}`).join(", ") || "nothing"}` +
        (s?.unused_calendars.length ? `; no market yet for ${s.unused_calendars.join(", ")}` : "")
    );
    if (sent.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT (sessions): ${sent.message ?? ""}`] });
      return 1;
    }
    if (!dryRun) writeCalendarState({ sessions_read_at: readAt });
    const changed = s?.changes.length ?? 0;
    reportStepResult(changed === 0 ? { nothing_to_do: "no session changed" } : { inserted: changed });
    return 0;
  } catch (err) {
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}`] });
    log(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    reportStepResult({ problems: [message.slice(0, 500)] });
    log(`FAILED: ${message}`);
    process.exitCode = 1;
  });
