/**
 * The problem report (`npm run report`): what is wrong with an installation, for the maintainer, with
 * nothing of the person's in it. Sections are read one by one, so what cannot be read says why and the
 * rest is still written; nothing here needs the app running, a database or a finished setup.
 *
 * It takes no plain string into a line (`shown.ts`), and what it reads is chosen by name: a new
 * condition, step, kind or log line is counted as not listed until the code lists it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_INGEST_SERVICE_PORT,
  DEFAULT_SERVER_PORT,
  INGEST_KINDS,
  INGEST_NOTICE_KEY_PREFIX,
  PROBLEM_REPORT_RESULT_PREFIX,
  problemReportDatabaseSchema,
  SOURCE_IDS,
  type IngestNoticeFamily,
  type ProblemReportDatabase,
  type ProblemReportPart,
  type ProblemReportStep,
  type SourceId,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { LiderReaderState } from "../lider/readerEnv.js";
import { parsePort } from "../numberArgs.js";
import { resolveInboxDir } from "../paths.js";
import { ALL_ATOMS } from "../runner/atoms.js";
import { serviceErrorClassOf } from "../service/processErrors.js";
import { backupsSkip, loadSetupConfig, type SetupConfig } from "../setup/setupConfig.js";
import { readMachineFacts } from "../start/machineFacts.js";
import { clientBuildOf, portFree } from "../start/startFacts.js";
import { prerequisiteProblems, type MachineFacts } from "../start/startPlan.js";
import { errorsInLog } from "./logErrors.js";
import { publishedBase, PublishedSource, type RawError } from "./publishedSource.js";
import { count, joined, line, listed, megabytes, moment, since, UNLISTED, version, writtenInCode, yesNo, type ProblemReport, type ReportSection, type Shown } from "./shown.js";

export type ReportPlace = { repoRoot: string; cfraserDir: string; databaseFile: string; env: NodeJS.ProcessEnv; now: Date };

/** The logs of `npm start` (`startPlan.ts`, `startMain.ts`) and of the LaunchAgents. */
const LOG_FILES = ["server.log", "ingest-service.log", "client-build.log"] as const;
const LOG_TAIL_BYTES = 8 * 1024 * 1024;
const ERRORS_SHOWN = 15;
const HEALTH_TIMEOUT_MS = 4_000;
/** A whole-file integrity check of a large database on a slow disk. */
const DATABASE_READ_MS = 10 * 60_000;

/** The notices that stand for a document not taken in, by what became of it. */
const DOCUMENT_NOTICES: readonly { state: Shown; families: readonly IngestNoticeFamily[] }[] = [
  { state: line`not placed by any rule`, families: ["inbox-pdf-unplaced"] },
  { state: line`refused, unverified or not decoded`, families: ["card-statement-held", "card-statement-unverified", "cartola-pending", "deposit-certificate-pending", "metlife-receipt-undecoded", "broker-mail-review", "mail-first-read-skipped"] },
  { state: line`waiting for another document`, families: ["santander-statement-waiting", "payment-receipt-waiting", "bank-feed-waiting"] },
];

/** The machine facts by name; the npm packages are not one: this runs on them. */
const HAS_NAMES: Readonly<Record<string, Shown>> = {
  sqlite: line`database module`,
  qpdf: line`qpdf`,
  pdftotext: line`pdftotext`,
  pythonEnv: line`Python environment`,
  liderReader: line`Lider reader`,
  uv: line`uv`,
  chrome: line`Chrome`,
};

const errorOf = (err: unknown): Pick<RawError, "class" | "code"> => {
  const [, name = "", code = null] = /^([^[]*)(?:\[(.*)\])?$/.exec(serviceErrorClassOf(err)) ?? [];
  return { class: name, code };
};

// -- Sections -----------------------------------------------------------------------------------

/** `published`: the commit is the published one this copy is made from, never one made here. */
type Commit = { id: string; published: { ref: string } | null };

function appLines({ repoRoot }: ReportPlace, commit: Commit | null): Shown[] {
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  /** One fact each: a copy without origin/main still has a commit. */
  const fact = (name: Shown, read: () => Shown): Shown => {
    const answer = attempt(read);
    return line`${name}: ${"value" in answer ? answer.value : line`git does not say`}`;
  };
  return [
    fact(line`Commit`, () => {
      if (commit === null) throw new Error("no commit");
      return line`${writtenInCode(commit.id)}, of ${moment(git("log", "-1", "--format=%cI", commit.id).trim())}${commit.published ? line`, a published one` : line``}`;
    }),
    fact(line`Against the published version as last fetched`, () => {
      if (!commit?.published) throw new Error("nothing is published here");
      const [behind = NaN, ahead = NaN] = git("rev-list", "--left-right", "--count", `${commit.published.ref}...HEAD`).trim().split(/\s+/).map(Number);
      return line`${count(ahead)} commits of its own, ${count(behind)} missing`;
    }),
    fact(line`Local changes`, () => {
      const status = git("status", "--porcelain").split("\n").filter((l) => l !== "");
      const added = status.filter((l) => l.startsWith("??")).length;
      return line`${yesNo(status.length > 0)} (${count(status.length - added)} files changed, ${count(added)} not in git)`;
    }),
  ];
}

const LIDER_READER_STATES: readonly LiderReaderState[] = ["missing", "outdated", "current"];

/**
 * The machine as the rules of a start see it. Those rules (`startPlan.ts`) word their own sentences, so
 * they are handed nothing that is not already shown, whatever they come to print: of the setup, its switches.
 */
export function machineLines(read: MachineFacts, setup: SetupConfig | null): Shown[] {
  const facts: MachineFacts = {
    platform: listed(read.platform, ["darwin", "linux", "win32"]) as string as NodeJS.Platform,
    nodeVersion: version(read.nodeVersion),
    wantedNodeVersion: version(read.wantedNodeVersion),
    has: Object.fromEntries(Object.entries(read.has).map(([key, value]) => [key, typeof value === "boolean" ? value : listed(value, LIDER_READER_STATES)])) as unknown as MachineFacts["has"],
    pythonEnvBehind: read.pythonEnvBehind.length === 0 ? [] : [line`${count(read.pythonEnvBehind.length)} differences`],
  };
  const switches: SetupConfig | null =
    setup === null ? null : { version: 1, sources: Object.fromEntries(SOURCE_IDS.flatMap((source) => (setup.sources[source] ? [[source, { enabled: setup.sources[source].enabled }]] : []))) };
  const has = Object.entries(facts.has).flatMap(([key, value]) => (HAS_NAMES[key] ? [line`${HAS_NAMES[key]} ${typeof value === "boolean" ? yesNo(value) : writtenInCode(value)}`] : []));
  const problems = prerequisiteProblems(facts, switches);
  return [
    line`Node ${version(read.nodeVersion)}`,
    line`Present: ${joined(has, ", ")}`,
    problems.length === 0 ? line`Nothing a start needs is missing` : line`Missing for a start:`,
    ...problems.map((p) => line`  - ${writtenInCode(p)}`),
  ];
}

const systemLine = (): Shown => line`macOS ${version((spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout ?? "").trim())}, ${listed(process.arch, ["arm64", "x64"])}`;

function setupLines({ repoRoot, env }: ReportPlace, setup: SetupConfig | null): Shown[] {
  // It asks git for the commit: a copy without git has pages all the same.
  const build = attempt(() => clientBuildOf(repoRoot));
  return [
    setup === null ? line`npm run setup never ran here (every source counts as on)` : line`npm run setup ran`,
    line`Copies off this computer: ${backupsSkip() === null ? line`on` : line`off`}`,
    line`App pages built: ${"value" in build ? { current: line`for this commit`, stale: line`for another commit`, missing: line`no` }[build.value] : line`for a commit git does not say`}`,
    ...(env.NW_TRACKER_TEST_DB?.trim() ? [line`NW_TRACKER_TEST_DB is set: the database read is the one it names`] : []),
  ];
}

async function healthLine(name: Shown, variable: "PORT" | "INGEST_SERVICE_PORT", fallback: number, route: string, env: NodeJS.ProcessEnv): Promise<Shown> {
  const port = parsePort(variable, env[variable], fallback);
  const where = port === fallback ? line`` : line` (set to another port than the usual one)`;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { redirect: "error", signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    await res.body?.cancel();
    return line`${name}: answers with status ${count(res.status)}${where}`;
  } catch {
    // Not running is a finding, not a failure of the report.
    return (await portFree(port)) ? line`${name}: not running${where}` : line`${name}: its port is taken, and nothing answers there${where}`;
  }
}

const STEP_SOURCES: ReadonlyMap<string, readonly SourceId[]> = new Map(
  ALL_ATOMS.flatMap((atom) => {
    const sources: SourceId[] = [...(atom.source ? [atom.source] : []), ...(atom.resource === "gmail" ? (["mail"] as const) : [])];
    return Object.values(atom.forms).map((form) => [form.label, sources] as const);
  })
);

function failedStep(step: ProblemReportStep, source: PublishedSource): Shown {
  const why = step.timed_out ? line`stopped at its time limit` : step.failure_class === null ? line`unclassified` : writtenInCode(`${step.failure_class.class}/${step.failure_class.kind}`);
  const said = [...new Set(step.raw_problems.map((p) => source.messageSentence(p)))];
  return line`${listed(step.raw_label, STEP_SOURCES.keys())}: ${why}${said.length > 0 ? line` (${joined(said, "; ")})` : line``}`;
}

function sourceLines(setup: SetupConfig | null, steps: readonly ProblemReportStep[], published: PublishedSource): Shown[] {
  const lines = SOURCE_IDS.flatMap((source) => {
    const enabled = setup?.sources[source]?.enabled;
    const state = setup === null || enabled === true ? line`on` : enabled === false ? line`off` : line`off, never answered`;
    const own = steps.filter((s) => STEP_SOURCES.get(s.raw_label)?.includes(source));
    const at = own.map((s) => s.at).sort().at(-1);
    if (at === undefined) return [line`${writtenInCode(source)}: ${state}; no run recorded`];
    const last = own.filter((s) => s.at === at);
    const failed = own.filter((s) => !s.ok);
    return [
      line`${writtenInCode(source)}: ${state}; last run ${moment(at)}, ${count(last.length)} steps, ${count(last.filter((s) => !s.ok).length)} failed`,
      ...failed.map((s) => line`  - failed the last time it ran (${moment(s.at)}): ${failedStep(s, published)}`),
    ];
  });
  const others = steps.filter((s) => !s.ok && (STEP_SOURCES.get(s.raw_label)?.length ?? 0) === 0);
  return [...lines, line`Steps of no source that failed the last time they ran: ${count(others.length)}`, ...others.map((s) => line`  - ${moment(s.at)}: ${failedStep(s, published)}`)];
}

/** Counts that a word closed in the server's script names; null there is a word it does not list. */
const word = (value: string | null): Shown => (value === null ? UNLISTED : writtenInCode(value));

function byKind(rows: readonly { kind: string | null; status: string | null; count: number }[]): Shown[] {
  if (rows.length === 0) return [line`  none`];
  const kinds = [...new Set(rows.map((r) => r.kind))];
  return kinds.map((kind) => line`  ${word(kind)}: ${joined(rows.filter((r) => r.kind === kind).map((r) => line`${word(r.status)} ${count(r.count)}`), ", ")}`);
}

function documentLines(documents: ProblemReportDatabase["documents"], conditions: ProblemReportDatabase["conditions"], source: PublishedSource): Shown[] {
  const open = "value" in conditions ? conditions.value : [];
  return [
    line`Read and stored, by kind:`,
    ...partLines(documents, source, (rows) => (rows.length === 0 ? [line`  none`] : rows.map((r) => line`  ${r.kind === null ? UNLISTED : listed(r.kind, INGEST_KINDS.map((k) => k.kind))}: ${count(r.count)}`))),
    line`Not taken in, by the open notices about them (a notice may stand for several):`,
    ...("failed" in conditions
      ? [line`  could not be read`]
      : DOCUMENT_NOTICES.flatMap(({ state, families }) =>
          families.flatMap((family) => open.filter((c) => c.prefix === `${INGEST_NOTICE_KEY_PREFIX}${family}:`).map((c) => line`  ${state}: ${writtenInCode(family)} ${count(c.count)}`))
        )),
  ];
}

function inboxLines(): Shown[] {
  const dir = resolveInboxDir();
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith(".")) : [];
  const of = (...extensions: string[]): Shown => count(files.filter((f) => extensions.includes(path.extname(f.name).toLowerCase())).length);
  return [line`Files waiting in the inbox: ${count(files.length)} (${of(".pdf")} PDF, ${of(".xls", ".xlsx")} spreadsheets)`];
}

function errorLines(error: RawError, source: PublishedSource, how: Shown, python = false): Shown[] {
  return [line`- ${source.errorName(error)}: ${source.messageSentence(error.message)}`, line`    ${how}`, line`    at ${source.frames(error.stack, python ? "python" : "v8")}`];
}

/** The end of a log: whole lines. */
function logTail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    return size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function logLines(file: string, source: PublishedSource, now: Date): Shown[] {
  if (!fs.existsSync(file)) return [line`no such log`];
  const errors = errorsInLog(logTail(file));
  return [
    line`${megabytes(fs.statSync(file).size)}, ${count(errors.length)} different errors in its last part${errors.length > ERRORS_SHOWN ? line`, the newest ${count(ERRORS_SHOWN)} here` : line``}`,
    ...errors.slice(0, ERRORS_SHOWN).flatMap((e) => errorLines(e, source, line`${e.step === null ? line`` : line`in the step ${listed(e.step, STEP_SOURCES.keys())}, `}${count(e.count)} times, last ${since(e.last, now)}`, e.python)),
  ];
}

// -- The database, read by the server's own script -----------------------------------------------

/** Null when there is none. Its errors are the script's: what it printed of them is not repeated. */
function readDatabase({ repoRoot, databaseFile }: ReportPlace): ProblemReportDatabase | null {
  if (!fs.existsSync(databaseFile)) return null;
  const script = spawnSync(process.execPath, ["--import", "tsx", "scripts/problem-report-db.ts", `--db=${databaseFile}`], {
    cwd: path.join(repoRoot, "server"),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: DATABASE_READ_MS,
  });
  if (script.error) throw script.error;
  const result = script.stdout.split(PROBLEM_REPORT_RESULT_PREFIX)[1];
  if (script.status !== 0 || result === undefined) throw new Error("the server's script did not read the database");
  return parseJsonWith(problemReportDatabaseSchema, result, "the server's script's answer");
}

function partLines<T>(read: ProblemReportPart<T>, source: PublishedSource, lines: (value: T) => Shown[]): Shown[] {
  return "value" in read ? lines(read.value) : [line`  could not be read: ${source.errorName({ class: read.failed.error_class, code: read.failed.code })}`];
}

function databaseLines(place: ReportPlace, db: ProblemReportDatabase, source: PublishedSource): Shown[] {
  /** A name is shown once it is public: this copy may have a migration of its own. */
  const migrationFile = (name: string | null): Shown => {
    const file = name === null ? UNLISTED : source.fileName(`server/migrations/${name}`);
    return file === UNLISTED ? line`one that is not published` : file;
  };
  return [
    line`Size: ${megabytes(fs.statSync(place.databaseFile).size)}`,
    ...(db.unread_writes ? [line`Its last writes are not in these figures: the server ended without storing them`] : []),
    ...partLines(db.migrations, source, (m) => [
      line`Migrations: ${count(m.applied)} applied, the newest ${m.newest === null ? line`unknown` : migrationFile(m.newest)}`,
      line`  waiting for a start: ${count(m.pending.length)}${m.pending.length === 0 ? line`` : line` (from ${migrationFile(m.pending[0] ?? null)})`}`,
      line`  unknown to this version: ${count(m.unlisted)}`,
    ]),
    line`Integrity check:`,
    ...partLines(db.integrity_problems, source, (n) => [n === 0 ? line`  passed` : line`  ${count(n)} problems (it stops at 100)`]),
    line`Foreign keys:`,
    ...partLines(db.foreign_key_problems, source, (tables) => (tables.length === 0 ? [line`  passed`] : tables.map((t) => line`  ${source.tableName(t.raw_table)}: ${count(t.rows)} rows`))),
  ];
}

// -- The whole ------------------------------------------------------------------------------------

function attempt<T>(read: () => T): { value: T } | { error: unknown } {
  try {
    return { value: read() };
  } catch (error) {
    return { error };
  }
}

export async function buildProblemReport(place: ReportPlace): Promise<ProblemReport> {
  const published = attempt(() => PublishedSource.read(place.repoRoot));
  const source = "value" in published ? published.value : PublishedSource.none();
  const base = attempt(() => publishedBase(place.repoRoot));
  const commitRead = "value" in base ? { value: base.value.commit } : attempt(() => execFileSync("git", ["rev-parse", "HEAD"], { cwd: place.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  const commit: Commit | null = "value" in commitRead && /^[0-9a-f]{40}$/.test(commitRead.value) ? { id: commitRead.value, published: "value" in base ? { ref: base.value.ref } : null } : null;

  const failed = (error: unknown): Shown[] => [line`could not be read: ${source.errorName(errorOf(error))}`];
  const sections: ReportSection[] = [];
  const section = async (title: string, read: () => Shown[] | Promise<Shown[]>): Promise<void> => {
    sections.push({ title, lines: await Promise.resolve().then(read).catch(failed) });
  };

  const setupRead = attempt(loadSetupConfig);
  const setup = "value" in setupRead ? setupRead.value : null;
  const database = attempt(() => readDatabase(place));
  /** A section of the database: the same reason in each when there is none. */
  const fromDatabase = (title: string, lines: (db: ProblemReportDatabase) => Shown[]) =>
    section(title, () => {
      if ("error" in database) return failed(database.error);
      return database.value === null ? [line`there is no database yet: no start has made it`] : lines(database.value);
    });

  await section("App", () => [
    ...appLines(place, commit),
    ...("error" in published ? [line`What is published cannot be told, so every error message below is withheld but the libraries' own`] : []),
  ]);
  await section("Computer", () => [systemLine(), ...machineLines(readMachineFacts(place.repoRoot), setup)]);
  await section("Setup", () => ("error" in setupRead ? [line`the setup's file does not read:`, ...failed(setupRead.error)] : setupLines(place, setup)));
  await section("Running now", async () => [
    await healthLine(line`Server`, "PORT", DEFAULT_SERVER_PORT, "/api/health", place.env),
    await healthLine(line`Ingest service`, "INGEST_SERVICE_PORT", DEFAULT_INGEST_SERVICE_PORT, "/health", place.env),
  ]);
  await section("Sources", () => {
    const why = "error" in setupRead ? [line`Which are on is not known: the setup's file does not read`] : [];
    if ("error" in database || database.value === null) return [...why, ...sourceLines(setup, [], source), line`The runs are in the database, which could not be read (see «Database»)`];
    return [...why, ...partLines(database.value.last_steps, source, (steps) => sourceLines(setup, steps, source))];
  });
  await fromDatabase("Runs and queue", (db) => [line`Ingest runs:`, ...partLines(db.runs, source, byKind), line`Queue:`, ...partLines(db.jobs, source, byKind)]);
  await fromDatabase("Open conditions", (db) =>
    partLines(db.conditions, source, (all) => (all.length === 0 ? [line`none`] : all.map((c) => line`${word(c.prefix)} ${count(c.count)}`)))
  );
  await fromDatabase("Documents", (db) => documentLines(db.documents, db.conditions, source));
  await section("Inbox", inboxLines);
  await fromDatabase("Database", (db) => databaseLines(place, db, source));
  await fromDatabase("Server errors on file", (db) =>
    partLines(db.errors, source, (errors) =>
      errors.length === 0
        ? [line`none`]
        : errors.flatMap((e) => {
            const [, name = "", code = null] = /^([^[]*)(?:\[(.*)\])?$/.exec(e.raw_class) ?? [];
            const last = since(new Date(`${e.last_seen.replace(" ", "T")}Z`), place.now);
            return errorLines({ class: name, code, message: e.raw_message, stack: e.raw_stack }, source, line`in ${source.siteName(e.raw_site)}, ${count(e.count)} times, last ${last}`);
          })
    )
  );
  for (const name of LOG_FILES) await section(`Log ${name}`, () => logLines(path.join(place.cfraserDir, name), source, place.now));
  return { sections, commit: commit?.id ?? null };
}
