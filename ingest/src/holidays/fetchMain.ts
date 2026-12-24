/**
 * Read the holiday library and send the calendars as one `calendar.holidays`
 * (docs/holiday-calendars-plan.md). The exchanges' sessions are the next step, a command of its own
 * (`sessionsMain.ts`, `fetch:market-sessions`): each has its own exit status, so a sessions read
 * that cannot run never fails holidays that were applied.
 *
 *   npm run fetch:holiday-calendars -w nw-tracker-ingest           # nightly; reads at most once a week
 *   … -- --force                                                   # read now whatever the last read was
 *   … -- --dry-run                                                 # read, then the server applies and rolls back
 *
 * The Python script (`python/holiday_calendars.py`, run by the uv environment's interpreter, `ingestPython()`) lists every holiday of 2015 through four
 * years ahead; each library name becomes its key here and an unknown name fails the step. Once a
 * month the same read carries feriados.cl's national days for this year and the next two, which the
 * server compares with Chile's stored days (a notification, never a change). The last read and the
 * last check are in `cfraser/.holiday-calendars-state.json`.
 */
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { holidayCalendarsKind, holidayKeyOfLibraryName, type HolidayCalendarCode, type HolidayCalendarsApplyDetails, type HolidayCalendarsPayload } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { feriadosClPageUrl, parseFeriadosClPage } from "./feriadosCl.js";
import { FROM_YEAR, READ_EVERY_DAYS, YEARS_AHEAD, readCalendarState, readWithinDays, runLibraryScript, writeCalendarState } from "./libraryRead.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

const FERIADOS_URL_BASE = "https://www.feriados.cl";

/** The Chile calendar month (`YYYY-MM`) of an instant. */
function chileMonth(at: Date): string {
  return chileDayOf(at).slice(0, 7);
}

type ScriptDay = { date: string; name?: string; key?: string; bank_only: boolean };
type ScriptOutput = { library_version: string; calendars: { calendar: HolidayCalendarCode; from_year: number; through_year: number; days: ScriptDay[] }[] };

async function readLibrary(throughYear: number): Promise<ScriptOutput> {
  const stdout = await runLibraryScript("holiday_calendars.py", "holidays", [`--from-year=${FROM_YEAR}`, `--through-year=${throughYear}`]);
  // json-ok: stdout of our own holiday_calendars.py
  return JSON.parse(stdout) as ScriptOutput;
}

async function readReferencePages(firstYear: number): Promise<NonNullable<HolidayCalendarsPayload["monthly_check"]>> {
  const years: NonNullable<HolidayCalendarsPayload["monthly_check"]>["years"] = [];
  for (let year = firstYear; year <= firstYear + 2; year += 1) {
    try {
      const res = await fetch(feriadosClPageUrl(FERIADOS_URL_BASE, year, firstYear), { headers: { "user-agent": "Mozilla/5.0 (holiday calendar check)" }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      years.push({ year, dates: parseFeriadosClPage(await res.text(), year), error: null });
    } catch (err) {
      years.push({ year, dates: null, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
    }
  }
  return { source_url_base: FERIADOS_URL_BASE, years };
}

async function main(): Promise<number> {
  const now = new Date();
  const state = readCalendarState();
  if (!force && readWithinDays(state.last_read_at, now)) {
    log(`read ${state.last_read_at}: less than ${READ_EVERY_DAYS} days ago`);
    reportStepResult({ nothing_to_do: `read less than ${READ_EVERY_DAYS} days ago` });
    return 0;
  }
  const month = chileMonth(now);
  const year = Number(month.slice(0, 4));
  const out = await readLibrary(year + YEARS_AHEAD);
  const calendars: HolidayCalendarsPayload["calendars"] = out.calendars.map((c) => ({
    calendar: c.calendar,
    from_year: c.from_year,
    through_year: c.through_year,
    days: c.days.map((d) => ({ date: d.date, key: d.key ?? holidayKeyOfLibraryName(c.calendar, d.name!), bank_only: d.bank_only })),
  }));
  const checkDue = state.last_check_month !== month;
  const payload: HolidayCalendarsPayload = {
    read_at: now.toISOString(),
    library_version: out.library_version,
    calendars,
    monthly_check: checkDue ? await readReferencePages(year) : null,
  };
  log(`holidays ${out.library_version}: ${calendars.map((c) => `${c.calendar} ${c.days.length} days`).join(", ")}${checkDue ? "; checking against feriados.cl" : ""}`);
  try {
    const result = await ingestClient().send(holidayCalendarsKind, payload, { channel: "api", ref: `holidays|${payload.read_at}` }, { dryRun });
    const d = result.details as HolidayCalendarsApplyDetails | undefined;
    log(`server: ${result.status}${dryRun ? " (dry run: rolled back)" : ""}; changed ${d?.changes.map((c) => `${c.calendar} +${c.added.length} -${c.removed.length} ~${c.rekeyed.length}`).join(", ") || "nothing"}`);
    if (result.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT: ${result.message ?? ""}`] });
      return 1;
    }
    if (!dryRun) {
      writeCalendarState({ last_read_at: payload.read_at, ...(checkDue ? { last_check_month: month } : {}) });
    }
    const changed = d?.changes.length ?? 0;
    reportStepResult(changed === 0 ? { nothing_to_do: "no holiday changed" } : { inserted: changed });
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
