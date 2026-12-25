import { joinedFirstRead, MAIL_HISTORY_STEP_LABELS, type IngestRunUnit } from "nw-tracker-contracts";
import { db } from "./db.js";
import type { DailyRunStep } from "./dailyRunLog.js";

/**
 * The newest runs looked at. A step with a first read to end runs again within minutes, so it is
 * among them; one only the daily poll runs is not, so the newest daily polls are read too.
 */
const RUNS_READ = 60;
const DAILY_RUNS_READ = 2;

/** Reports older than this are of another first read: a source set up later starts its own count. */
const FIRST_READ_DAYS = 14;

type FirstRead = { done: number; total: number };
type StepReports = { steps: string };
type RunReports = StepReports & { kind: string; units: string | null };

/** The run's steps, the last one to end first: a step that ran twice in one run is listed twice, in order. */
// json-ok: a run's steps, stored from the parsed report or progress (ingestRuns.ts)
const stepsOf = (row: StepReports): DailyRunStep[] => (JSON.parse(row.steps) as DailyRunStep[]).reverse();

/** Each step by its newest report that says something: a step that failed before it could say counts by the one before. */
function newestReports(rows: readonly StepReports[]): Map<string, FirstRead | undefined> {
  const newest = new Map<string, FirstRead | undefined>();
  for (const step of rows.flatMap(stepsOf)) {
    if (newest.has(step.label) || (!step.ok && !step.first_read)) continue;
    newest.set(step.label, step.first_read);
  }
  return newest;
}

/**
 * How far each step's latest first read came. A run whose step had none left to make says nothing of it,
 * and takes nothing back; nor does a report behind an earlier one of the same read (an inbox it could not open).
 */
function furthestReads(rows: readonly StepReports[]): Map<string, FirstRead> {
  const reads = new Map<string, FirstRead>();
  const settled = new Set<string>();
  for (const { label, ok, first_read: read } of rows.flatMap(stepsOf)) {
    if (!read || settled.has(label)) continue;
    const later = reads.get(label);
    // One that ended before a later one began (a new inbox) is another first read.
    if (later && ok && read.done >= read.total) settled.add(label);
    else if (!later || read.done > later.done) reads.set(label, read);
  }
  return reads;
}

/** The labels a daily poll left out: its gates skip a mail step only where there is nothing for it to read. */
function skippedByDailyPolls(rows: readonly RunReports[]): Set<string> {
  // json-ok: a run's units, stored from the parsed report or progress (ingestRuns.ts)
  const units = rows.flatMap((r) => (r.kind === "nightly" && r.units != null ? (JSON.parse(r.units) as Pick<IngestRunUnit, "skipped">[]) : []));
  return new Set(units.flatMap((u) => (u.skipped ?? []).map((k) => k.label)));
}

const STEPS_SQL = `SELECT kind, COALESCE(steps_json, json_extract(progress_json, '$.steps')) AS steps,
  COALESCE(units_json, json_extract(progress_json, '$.units')) AS units FROM ingest_runs`;
const REPORTED_SQL = `COALESCE(dry_run, 0) = 0 AND (steps_json IS NOT NULL OR progress_json IS NOT NULL)`;

/**
 * How much of the mailbox's history the mail steps have read (`ingestRunStepSchema.first_read`), the
 * running run's included; null once no step has a first read to make. The count never goes back while
 * one goes on: the steps whose first read ended count whole, and the ones no run has passed yet count
 * as not read, so neither an ending nor a beginning lowers it. A dry run, which remembers nothing,
 * counts for nothing.
 */
export function mailFirstReadMonths(): FirstRead | null {
  const recent = db
    .prepare(
      `${STEPS_SQL}
       WHERE (id IN (SELECT id FROM ingest_runs ORDER BY id DESC LIMIT ?)
              OR id IN (SELECT id FROM ingest_runs WHERE kind = 'nightly' AND steps_json IS NOT NULL ORDER BY id DESC LIMIT ?))
         AND ${REPORTED_SQL}
       ORDER BY id DESC`
    )
    .all(RUNS_READ, DAILY_RUNS_READ) as RunReports[];
  if (!recent.some((r) => r.steps.includes('"first_read"'))) return null;
  const newest = newestReports(recent);
  const reporting = db
    .prepare(`${STEPS_SQL} WHERE slot_at >= ? AND ${REPORTED_SQL} AND COALESCE(steps_json, progress_json) LIKE '%"first_read"%' ORDER BY id DESC`)
    .all(new Date(Date.now() - FIRST_READ_DAYS * 86_400_000).toISOString()) as RunReports[];
  const reads = furthestReads(reporting);
  if (reads.size === 0) return null;
  const skipped = skippedByDailyPolls(recent);
  const waiting = MAIL_HISTORY_STEP_LABELS.filter((label) => !newest.has(label) && !reads.has(label) && !skipped.has(label));
  if (waiting.length === 0 && ![...newest.values()].some((m) => m && m.done < m.total)) return null;
  // A later good run that says nothing of a first read had none left to make.
  const begun = [...reads].map(([label, read]) => (newest.has(label) && !newest.get(label) ? { done: read.total, total: read.total } : read));
  // How long a history not begun is, no one has said: as long as the longest.
  const longest = Math.max(...begun.map((r) => r.total));
  return joinedFirstRead([...begun, ...waiting.map(() => ({ done: 0, total: longest }))]);
}
