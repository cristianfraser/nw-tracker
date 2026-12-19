/**
 * The coded checks a reminder may carry (`reminders.check_kind` + `check_param`, migration 457): each
 * reads the app's state on the reminder's day and says it in lines the notification carries, and
 * whether it is clear (a `when_clear` reminder is then not raised, or is resolved). Closed list: the
 * reminder's free text is never read.
 *
 * - `dj1929` (`check_param` = the año tributario): each broker's DJ 1929 file (in or not yet), the
 *   app's build (built, blocked with what blocks it, not required) and each file's comparison.
 *   Clear = built, not provisional, and no broker file differs.
 */
import type { Dj1929Payload } from "nw-tracker-contracts/dto";
import { BROKER_DJ1929_BROKERS } from "nw-tracker-contracts";
import { db } from "./db.js";
import { buildDj1929 } from "./dj1929/build.js";
import { buildF22Draft } from "./f22/draft.js";

export const REMINDER_CHECK_KINDS = ["dj1929"] as const;
export type ReminderCheckKind = (typeof REMINDER_CHECK_KINDS)[number];

/** `signature`: the state's structured form (files, status, problems, comparisons), compared to notify again when it moves. */
export type ReminderCheckState = { clear: boolean; lines: string[]; signature: string };

/** The año tributario of a `dj1929` check's param. Throws on anything else. */
export function dj1929CheckTaxYear(param: string): number {
  const year = Number(param);
  if (!/^\d{4}$/.test(param) || year < 2017 || year > 2100) throw new Error(`reminder check dj1929: «${param}» is not an año tributario`);
  return year;
}

/** Throws unless the check kind and param are one the app evaluates. */
export function assertReminderCheck(kind: string, param: string): asserts kind is ReminderCheckKind {
  if (!(REMINDER_CHECK_KINDS as readonly string[]).includes(kind)) throw new Error(`reminder check: unknown kind «${kind}»`);
  if (kind === "dj1929") dj1929CheckTaxYear(param);
}

type StoredFile = { broker: string; received_at: string };

/** The DJ 1929 check's reading: the payload it built and the brokers' stored files. */
export function dj1929CheckReading(taxYear: number, todayYmd: string): { payload: Dj1929Payload; files: StoredFile[] } {
  const payload = buildDj1929(buildF22Draft(taxYear, todayYmd), todayYmd);
  const files = db.prepare(`SELECT broker, received_at FROM broker_dj1929_files WHERE tax_year = ? ORDER BY broker`).all(taxYear) as StoredFile[];
  return { payload, files };
}

/** Whether a DJ 1929 reading is clear: built for a closed year, no broker file differing. */
export function dj1929ReadingClear(payload: Dj1929Payload): boolean {
  return payload.status === "built" && !payload.provisional && payload.brokers.every((b) => b.status !== "differs");
}

function dj1929Lines(taxYear: number, payload: Dj1929Payload, files: StoredFile[]): string[] {
  const lines: string[] = [];
  for (const broker of BROKER_DJ1929_BROKERS) {
    const f = files.find((x) => x.broker === broker);
    lines.push(`${broker}'s DJ 1929 file for AT${taxYear}: ${f ? `in (${f.received_at.slice(0, 10)})` : "not yet"}`);
  }
  if (payload.status === "blocked") {
    lines.push(`The app's DJ 1929 for AT${taxYear} is blocked:`);
    for (const p of payload.problems) lines.push(`- ${p.code}: ${p.tickers.join(", ")}`);
  } else if (payload.status === "built") {
    lines.push(`The app's DJ 1929 for AT${taxYear} is built${payload.provisional ? " (provisional: the income year is open)" : ""}, ${payload.rows.length} row(s).`);
  } else {
    lines.push(`The app's DJ 1929 for AT${taxYear} is ${payload.status}${payload.reason ? ` (${payload.reason})` : ""}.`);
  }
  for (const b of payload.brokers) lines.push(`Compared with ${b.broker}'s file: ${b.status}${b.rate ? ` (converted at the ${b.rate.date} observado)` : ""}`);
  return lines;
}

/** The check's state today. Throws on an unknown kind or param. */
export function reminderCheckState(kind: string, param: string, todayYmd: string): ReminderCheckState {
  assertReminderCheck(kind, param);
  const taxYear = dj1929CheckTaxYear(param);
  const { payload, files } = dj1929CheckReading(taxYear, todayYmd);
  const signature = JSON.stringify({
    files: files.map((f) => [f.broker, f.received_at]),
    status: payload.status,
    provisional: payload.provisional,
    problems: payload.problems.map((p) => [p.code, [...p.tickers].sort()]),
    brokers: payload.brokers.map((b) => [b.broker, b.status]),
  });
  return { clear: dj1929ReadingClear(payload), lines: dj1929Lines(taxYear, payload, files), signature };
}
