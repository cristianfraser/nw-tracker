/**
 * What the problem report (`npm run report`, `ingest/src/report/`) says of the database, as one JSON
 * line (contracts `problemReport.ts`). It never imports `db.ts`, which would create and migrate it, and
 * leaves no file beside it.
 *
 *   tsx scripts/problem-report-db.ts --db=<absolute path>
 *
 * A figure is a count of rows by a word of a list in the code: a stored word its list lacks is null,
 * so a new kind, prefix or status is counted and never named. No title, body, reason, note or payload
 * is selected. The `raw_` fields (a step's label and problems, an error, a table) are reduced by the report itself.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  INGEST_KINDS,
  INGEST_NOTICE_FAMILIES,
  INGEST_NOTICE_KEY_PREFIX,
  INGEST_RUN_KINDS,
  ingestStepFailureClassSchema,
  PROBLEM_REPORT_RESULT_PREFIX,
  type ProblemReportDatabase,
  type ProblemReportPart,
  type ProblemReportStep,
} from "nw-tracker-contracts";
import { triageFamilySpecOf } from "nw-tracker-contracts/requests/conditionFindings";
import type { IngestRunStatus } from "../src/ingestRuns.js";
import { JOB_KINDS } from "../src/jobKinds.js";
import { JOB_STATUSES } from "../src/jobQueuePolicy.js";
import { SCHEMA_BASELINE_APPLIED_MIGRATIONS } from "../src/schemaBaseline.js";
import { GLOBAL_SYNC_SOURCES } from "../src/syncSourceIds.js";

const RUN_STATUSES: Record<IngestRunStatus, true> = { requested: true, done: true, failed: true, lost: true, skipped: true, not_started: true };
/** The runs whose steps are looked at for each step's last one: months of them. */
const RUNS_READ = 5_000;
const ERRORS_READ = 20;
const INTEGRITY_ROWS = 100;
const STEP_PROBLEMS_READ = 5;

const file = process.argv.find((a) => a.startsWith("--db="))?.slice("--db=".length);
if (!file) throw new Error("--db=<absolute path of a database> is required");

/**
 * With no server on it the database has no `-shm` file, and SQLite would create one to read it:
 * `immutable` keeps it from doing so, at the price of not seeing a write-ahead file left behind.
 */
const live = fs.existsSync(`${file}-shm`);
const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro${live ? "" : "&immutable=1"}`, { readOnly: true, timeout: 5_000 });

function part<T>(read: () => T): ProblemReportPart<T> {
  try {
    return { value: read() };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { failed: { error_class: err instanceof Error ? err.constructor.name : "NonError", code: typeof code === "string" ? code : null } };
  }
}

const listed = (value: unknown, list: readonly string[]): string | null => (typeof value === "string" && list.includes(value) ? value : null);
const rows = <T>(sql: string): T[] => db.prepare(sql).all() as T[];

/** Rows added up by the words `wordsOf` closes them to. */
function counted<R, W extends Record<string, string | null>>(all: readonly (R & { n: number })[], wordsOf: (row: R) => W): (W & { count: number })[] {
  const out = new Map<string, W & { count: number }>();
  for (const row of all) {
    const words = wordsOf(row);
    const key = JSON.stringify(words);
    out.set(key, { ...words, count: (out.get(key)?.count ?? 0) + row.n });
  }
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}

function migrations() {
  const files = fs.readdirSync(path.join(import.meta.dirname, "..", "migrations")).filter((f) => f.endsWith(".sql")).sort();
  const known = new Set([...SCHEMA_BASELINE_APPLIED_MIGRATIONS, ...files]);
  const applied = new Set(rows<{ id: string }>(`SELECT id FROM schema_migrations`).map((r) => r.id));
  const listedOnes = [...applied].filter((id) => known.has(id)).sort();
  return { applied: applied.size, newest: listedOnes.at(-1) ?? null, pending: files.filter((f) => !applied.has(f)), unlisted: applied.size - listedOnes.length };
}

function foreignKeyProblems() {
  const rowsOf = new Map<string, number>();
  for (const { table } of rows<{ table: string }>(`PRAGMA foreign_key_check`)) rowsOf.set(table, (rowsOf.get(table) ?? 0) + 1);
  return [...rowsOf].sort(([a], [b]) => a.localeCompare(b)).map(([table, count]) => ({ raw_table: table, rows: count }));
}

type StoredStep = { label?: unknown; ok?: unknown; timed_out?: unknown; failure_class?: unknown; problems?: unknown };

function lastSteps(): ProblemReportStep[] {
  const out = new Map<string, ProblemReportStep>();
  const runs = rows<{ kind: string; at: string; steps_json: string }>(
    `SELECT kind, COALESCE(finished_at, recorded_at, slot_at) AS at, steps_json FROM ingest_runs
     WHERE steps_json IS NOT NULL AND json_valid(steps_json) AND COALESCE(dry_run, 0) = 0 ORDER BY at DESC, id DESC LIMIT ${RUNS_READ}`
  );
  for (const run of runs) {
    // json-ok: each field is checked below
    const steps: unknown = JSON.parse(run.steps_json);
    if (!Array.isArray(steps)) continue;
    for (const step of steps as (StoredStep | null)[]) {
      if (typeof step?.label !== "string" || out.has(step.label)) continue;
      const failure = ingestStepFailureClassSchema.safeParse(step.failure_class);
      out.set(step.label, {
        raw_label: step.label,
        run_kind: INGEST_RUN_KINDS.find((k) => k === run.kind) ?? null,
        at: run.at,
        ok: step.ok === true,
        timed_out: step.timed_out === true,
        failure_class: failure.success ? failure.data : null,
        raw_problems: step.ok !== true && Array.isArray(step.problems) ? step.problems.filter((p) => typeof p === "string").slice(0, STEP_PROBLEMS_READ) : [],
      });
    }
  }
  return [...out.values()];
}

/** Families whose subject is itself a word of a list. A stock market's source is left out: it says what the person holds. */
const SUBJECTS: Readonly<Record<string, readonly string[]>> = {
  "sync:": ["all", ...GLOBAL_SYNC_SOURCES.filter((s) => !s.startsWith("stocks_"))],
  "job-overdue:": Object.keys(JOB_KINDS),
  "job-waiting:": Object.keys(JOB_KINDS),
};

/** The part of a condition key that a list in the code states: its family's prefix, and a notice's own family. */
function conditionPrefix(key: string): string | null {
  const prefix = triageFamilySpecOf(key)?.prefix ?? null;
  if (prefix !== null && SUBJECTS[prefix]) return `${prefix}${listed(key.slice(prefix.length), SUBJECTS[prefix]) ?? ""}`;
  if (prefix !== INGEST_NOTICE_KEY_PREFIX) return prefix;
  const family = listed(key.slice(prefix.length).split(":")[0], INGEST_NOTICE_FAMILIES);
  return family === null ? prefix : `${prefix}${family}:`;
}

const report: ProblemReportDatabase = {
  unread_writes: !live && fs.existsSync(`${file}-wal`) && fs.statSync(`${file}-wal`).size > 0,
  migrations: part(migrations),
  integrity_problems: part(() => rows<{ integrity_check: string }>(`PRAGMA integrity_check(${INTEGRITY_ROWS})`).filter((r) => r.integrity_check !== "ok").length),
  foreign_key_problems: part(foreignKeyProblems),
  runs: part(() =>
    counted(rows<{ kind: string; status: string; n: number }>(`SELECT kind, status, COUNT(*) AS n FROM ingest_runs GROUP BY 1, 2`), (r) => ({
      kind: listed(r.kind, INGEST_RUN_KINDS),
      status: listed(r.status, Object.keys(RUN_STATUSES)),
    }))
  ),
  jobs: part(() =>
    counted(rows<{ kind: string; status: string; n: number }>(`SELECT kind, status, COUNT(*) AS n FROM jobs GROUP BY 1, 2`), (r) => ({
      kind: listed(r.kind, Object.keys(JOB_KINDS)),
      status: listed(r.status, JOB_STATUSES),
    }))
  ),
  last_steps: part(lastSteps),
  conditions: part(() =>
    counted(
      rows<{ condition_key: string; n: number }>(
        `SELECT condition_key, 1 AS n FROM app_messages WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key IS NOT NULL`
      ),
      (r) => ({ prefix: conditionPrefix(r.condition_key) })
    )
  ),
  documents: part(() =>
    counted(rows<{ kind: string; n: number }>(`SELECT kind, COUNT(*) AS n FROM ingest_documents GROUP BY 1`), (r) => ({ kind: listed(r.kind, INGEST_KINDS.map((k) => k.kind)) }))
  ),
  errors: part(() =>
    rows(
      `SELECT site AS raw_site, error_class AS raw_class, sample_message AS raw_message, sample_stack AS raw_stack, count, last_seen
       FROM runtime_error_signatures ORDER BY last_seen DESC, hash LIMIT ${ERRORS_READ}`
    )
  ),
};
db.close();
console.log(PROBLEM_REPORT_RESULT_PREFIX + JSON.stringify(report));
