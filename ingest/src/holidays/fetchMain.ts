/**
 * Read the holiday libraries and send the calendars as one `calendar.holidays`
 * (docs/holiday-calendars-plan.md), then the exchanges' sessions as one `calendar.sessions`
 * (`python/market_sessions.py`, the exchange_calendars library; docs/history/market-data-model-plan.md).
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
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  holidayCalendarsKind,
  holidayKeyOfLibraryName,
  marketSessionsKind,
  type HolidayCalendarCode,
  type MarketCalendar,
  type MarketSessionsApplyDetails,
  type HolidayCalendarsApplyDetails,
  type HolidayCalendarsPayload,
} from "nw-tracker-contracts";
import { log } from "../log.js";
import { resolveCfraserDir } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { feriadosClPageUrl, parseFeriadosClPage } from "./feriadosCl.js";

const run = promisify(execFile);
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

/** The window starts here (the app's history) and ends this many years past the current one. */
const FROM_YEAR = 2015;
const YEARS_AHEAD = 4;
const READ_EVERY_DAYS = 7;
const FERIADOS_URL_BASE = "https://www.feriados.cl";

type State = { last_read_at: string | null; last_check_month: string | null };
const stateFile = (): string => path.join(resolveCfraserDir(), ".holiday-calendars-state.json");

function readState(): State {
  if (!fs.existsSync(stateFile())) return { last_read_at: null, last_check_month: null };
  // json-ok: this module wrote the file (below)
  const raw = JSON.parse(fs.readFileSync(stateFile(), "utf-8")) as Partial<State>;
  return { last_read_at: raw.last_read_at ?? null, last_check_month: raw.last_check_month ?? null };
}

/** The Chile calendar month (`YYYY-MM`) of an instant. */
function chileMonth(at: Date): string {
  return chileDayOf(at).slice(0, 7);
}

type ScriptDay = { date: string; name?: string; key?: string; bank_only: boolean };
type ScriptOutput = { library_version: string; calendars: { calendar: HolidayCalendarCode; from_year: number; through_year: number; days: ScriptDay[] }[] };

async function readLibrary(throughYear: number): Promise<ScriptOutput> {
  const { stdout } = await run(ingestPython(), [path.join(pythonDir(), "holiday_calendars.py"), `--from-year=${FROM_YEAR}`, `--through-year=${throughYear}`], {
    maxBuffer: 16 * 1024 * 1024,
  });
  // json-ok: stdout of our own holiday_calendars.py
  return JSON.parse(stdout) as ScriptOutput;
}

/** The exchanges whose sessions are read (a calendar no market uses is listed by the server, never stored). */
const SESSION_CALENDARS = ["XNYS", "XLON", "XKRX", "XTKS", "XHKG"] as const;

async function readSessions(throughYear: number): Promise<{ library_version: string; calendars: MarketCalendar[] }> {
  const { stdout } = await run(
    ingestPython(),
    ["-W", "ignore", path.join(pythonDir(), "market_sessions.py"), `--from=${FROM_YEAR}-01-01`, `--through=${throughYear}-12-31`, ...SESSION_CALENDARS],
    { maxBuffer: 16 * 1024 * 1024 }
  );
  // json-ok: stdout of our own market_sessions.py; the client validates the payload before sending
  return JSON.parse(stdout) as { library_version: string; calendars: MarketCalendar[] };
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
  const state = readState();
  if (!force && state.last_read_at != null && now.getTime() - new Date(state.last_read_at).getTime() < READ_EVERY_DAYS * 86_400_000) {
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
    const sessions = await readSessions(year + YEARS_AHEAD);
    const sent = await ingestClient().send(
      marketSessionsKind,
      { read_at: payload.read_at, library_version: sessions.library_version, calendars: sessions.calendars },
      { channel: "api", ref: `sessions|${payload.read_at}` },
      { dryRun }
    );
    const s = sent.details as MarketSessionsApplyDetails | undefined;
    log(
      `sessions ${sessions.library_version}: ${sent.status}; changed ${s?.changes.map((c) => `${c.market} +${c.added.length} -${c.removed.length} ~${c.retimed.length}`).join(", ") || "nothing"}` +
        (s?.unused_calendars.length ? `; no market yet for ${s.unused_calendars.join(", ")}` : "")
    );
    if (sent.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT (sessions): ${sent.message ?? ""}`] });
      return 1;
    }
    if (!dryRun) {
      fs.writeFileSync(stateFile(), JSON.stringify({ last_read_at: payload.read_at, last_check_month: checkDue ? month : state.last_check_month }, null, 2) + "\n");
    }
    const changed = (d?.changes.length ?? 0) + (s?.changes.length ?? 0);
    reportStepResult(changed === 0 ? { nothing_to_do: "no holiday or session changed" } : { inserted: changed });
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
