/**
 * What the two calendar steps share (`fetchMain.ts`: the holidays; `sessionsMain.ts`: the
 * exchanges' sessions): the window, the weekly gate and its state file, and how a Python library
 * script is run. The steps are separate commands so that one's failure never fails the other.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCfraserDir } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";

const run = promisify(execFile);

/** The window starts here (the app's history) and ends this many years past the current one. */
export const FROM_YEAR = 2015;
export const YEARS_AHEAD = 4;
export const READ_EVERY_DAYS = 7;

/** `last_read_at` is the holidays' read, `sessions_read_at` the sessions': each step gates on its own. */
export type CalendarReadState = { last_read_at: string | null; last_check_month: string | null; sessions_read_at: string | null };
const stateFile = (): string => path.join(resolveCfraserDir(), ".holiday-calendars-state.json");

export function readCalendarState(): CalendarReadState {
  if (!fs.existsSync(stateFile())) return { last_read_at: null, last_check_month: null, sessions_read_at: null };
  // json-ok: this module wrote the file (below)
  const raw = JSON.parse(fs.readFileSync(stateFile(), "utf-8")) as Partial<CalendarReadState>;
  return { last_read_at: raw.last_read_at ?? null, last_check_month: raw.last_check_month ?? null, sessions_read_at: raw.sessions_read_at ?? null };
}

/** Write one step's fields and keep the other's as they are on disk now. */
export function writeCalendarState(fields: Partial<CalendarReadState>): void {
  fs.writeFileSync(stateFile(), JSON.stringify({ ...readCalendarState(), ...fields }, null, 2) + "\n");
}

export function readWithinDays(lastReadAt: string | null, now: Date): boolean {
  return lastReadAt != null && now.getTime() - new Date(lastReadAt).getTime() < READ_EVERY_DAYS * 86_400_000;
}

/**
 * The status a library script exits with when the package it reads is not installed in the
 * environment (`holiday_calendars.py`, `market_sessions.py`: keep equal to their
 * `MISSING_PACKAGE_EXIT`). A status, so nothing reads the script's words.
 */
export const MISSING_PACKAGE_EXIT = 3;

/** The command that builds the Python environment from `uv.lock` (ingest/README.md «Python»). */
export const PYTHON_SETUP_COMMAND = "cd ingest/python && uv sync --frozen";

/** A library script could not import its package: a setup step is owed, not a failed read. */
export class PythonPackageMissingError extends Error {
  constructor(readonly packageName: string) {
    super(`setup: the Python environment lacks the \`${packageName}\` package this step reads. Install it with \`${PYTHON_SETUP_COMMAND}\` (needs uv: https://docs.astral.sh/uv/), then run the step again.`);
    this.name = "PythonPackageMissingError";
  }
}

/** Run one of the library scripts and return its stdout; `packageName` is the package it imports. */
export async function runLibraryScript(script: string, packageName: string, scriptArgs: readonly string[], interpreterArgs: readonly string[] = []): Promise<string> {
  try {
    const { stdout } = await run(ingestPython(), [...interpreterArgs, path.join(pythonDir(), script), ...scriptArgs], { maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    throw libraryScriptFailure(err, packageName);
  }
}

/** A script's failure as the step's: its missing-package status is the setup message, anything else itself. */
export function libraryScriptFailure(err: unknown, packageName: string): unknown {
  return err instanceof Error && (err as Error & { code?: unknown }).code === MISSING_PACKAGE_EXIT ? new PythonPackageMissingError(packageName) : err;
}
