/**
 * A new installation from documents an earlier one kept: the real polls, parsers and importers over
 * an empty database, with no sign-in and no network (docs/document-replay.md).
 *
 *   npm run replay:documents -w nw-tracker-ingest -- --capture=<a cfraser/ folder> --reference-db=<an nw-tracker.db> --out=<folder>
 *     --drop-before=<YYYY-MM>       leave out the documents before a month
 *     --gaps=<seed>                 lose random months, per kind of document, …
 *     --gaps-older-than=<years>     … among those older than this (default 3)
 *     --late                        with --gaps: what was lost arrives afterwards, so the end must be the full import's
 *     --shuffle=<seed>              the documents in random arrivals, a full poll after each …
 *     --batches=<n>                 … this many (default 3)
 *     --twice                       then everything again on the same database, which must not change
 *     --keep                        keep the work folder (it holds the documents and the database)
 *     --name=<text>                 the summary's file name (default «replay»)
 *   … -- --compare=<a.json>,<b.json>            what differs between two summaries
 *   … -- --summarize-db=<db> --out=<folder>     the summary of any database
 *
 * The capture and the reference database are only read. The reference, the same installation's, gives
 * the public prices, rates and symbol facts the server would have fetched. Exit status: non-zero when
 * a site was reached for, a job is left, a trade that was read is not booked, a source in use has
 * nothing in the capture or never reached the server (`captureCoverage.ts`), a step's last run
 * failed, or `--twice` changed something.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { parseEnvFlag } from "nw-tracker-contracts/formats/flags";
import { DOCUMENT_REPLAY_RESULT_PREFIX, DOCUMENT_REPLAY_WORK_ENV, type IngestRunCompletion, type IngestRunRequest, type SourceId } from "nw-tracker-contracts";
import { failedStepProblems, failedSteps, type FailedSteps } from "./failedSteps.js";
import { numberArgs } from "./replayArgs.js";
import { ensureDir, resolveRepoRoot } from "../paths.js";
import { processStepRunner, readIngestScripts } from "../runner/steps.js";
import { runRequestedRun, runStepEnv } from "../runner/runRequest.js";
import { ingestClient } from "../serverApi.js";
import { reportedSourceSwitches } from "../setup/setupConfig.js";
import { capturedSwitches, DOCUMENT_RULES, readCapture, RULE_FOLDERS, stageDocuments, stageSettings, type CapturedDocument } from "./capture.js";
import { captureCoverage, documentMonths, sourcesInUse } from "./captureCoverage.js";
import { assertCaptureFolder, assertOutFolder, summaryName } from "./places.js";
import { replayScripts, replayStepRunner } from "./replaySteps.js";
import { sandboxProfile } from "./sandbox.js";
import { tallyRoutes, type RouteStatuses } from "./routeStatuses.js";
import { serverAnswers } from "./serverAnswers.js";
import { selectDocuments, shuffledBatches } from "./selection.js";
import { summaryDiff, summaryText, type ReplaySummary } from "./summaryDiff.js";
import { unbookedDocumentProblems } from "./unbookedDocuments.js";
import { unprovenGoalProblems } from "./unprovenGoals.js";
import { waitingTradeProblems } from "./waitingTrades.js";
import { inWorkFolder } from "./workFolder.js";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
/** npm runs this in ingest/: a relative path is relative to where the command was typed. */
const pathArg = (name: string): string => {
  const v = arg(name);
  if (!v) throw new Error(`--${name}= is required`);
  return path.resolve(process.env.INIT_CWD ?? process.cwd(), v);
};

const repoRoot = resolveRepoRoot();
const serverDir = path.join(repoRoot, "server");
/** Polls without new documents before «still changing» is a finding. The first run of an installation needs a few: what waits is sent again. */
const MAX_POLLS_PER_BATCH = 5;

function readJson(file: string): ReplaySummary {
  // json-ok: a summary this command wrote; only its numbers are read
  return JSON.parse(fs.readFileSync(file, "utf8")) as ReplaySummary;
}

/** Run one of the server's replay scripts and return the JSON of its result line (null when it prints none). */
function serverScript(script: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): unknown {
  const r = spawnSync(process.execPath, ["--import", "tsx", `scripts/${script}`, ...args], { cwd: serverDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${script} failed (${r.status ?? r.signal}): ${r.stderr.slice(-2000)}`);
  const [, result] = r.stdout.split(DOCUMENT_REPLAY_RESULT_PREFIX);
  // json-ok: the output of this repo's own script
  return result === undefined ? null : (JSON.parse(result) as unknown);
}

function writeSummary(summary: ReplaySummary): void {
  const out = ensureDir(pathArg("out"));
  const name = summaryName(arg("name"));
  fs.writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(path.join(out, `${name}.txt`), summaryText(summary));
  console.log(`summary: ${path.join(out, `${name}.json`)}`);
}

// -- Outside the wall: the work folder, the wall itself -------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** The main checkout too: a worktree's live data is there. */
function checkouts(): string[] {
  const git = spawnSync("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  if (git.status !== 0) throw new Error("git does not say where the main checkout is, whose live data the wall must cover");
  return [...new Set([repoRoot, path.dirname(git.stdout.trim())])];
}

async function launch(): Promise<number> {
  if (parseEnvFlag("DEMO_MODE", process.env.DEMO_MODE) === true) throw new Error("DEMO_MODE is on: a replay holds a person's documents, never the demo's");
  const capture = pathArg("capture");
  const reference = pathArg("reference-db");
  assertCaptureFolder(capture);
  assertOutFolder(pathArg("out"), capture);
  summaryName(arg("name"));
  const out = ensureDir(pathArg("out"));
  if (!fs.existsSync("/usr/bin/sandbox-exec")) throw new Error("a replay needs macOS's sandbox-exec: without it nothing holds Python and the other tools off the network");
  return inWorkFolder(flag("keep"), async (work) => {
    for (const dir of ["home", "tmp", "sync", "bin"]) ensureDir(path.join(work, dir));
    // An empty Keychain: `security`'s status for an item that does not exist. The wall refuses the real one.
    fs.writeFileSync(path.join(work, "bin", "security"), "#!/bin/sh\nexit 44\n", { mode: 0o755 });
    // SQLite's own copy: the files of a database in use, copied one by one, may not belong together.
    const db = path.join(work, "replay.db");
    serverScript("document-replay.ts", ["snapshot", `--reference=${reference}`], { ...process.env, [DOCUMENT_REPLAY_WORK_ENV]: work, NW_TRACKER_TEST_DB: db });
    const port = await freePort();
    const roots = checkouts();
    const profile = path.join(work, "wall.sb");
    fs.writeFileSync(
      profile,
      sandboxProfile({
        serverPort: port,
        workDir: work,
        unreadable: [...roots.flatMap((r) => [".env", "cfraser", "server/data"].map((p) => path.join(r, p))), path.join(os.homedir(), "Library", "Keychains")].filter((p) => fs.existsSync(p)),
      })
    );
    // Built from nothing: no setting or secret of the shell reaches a step.
    const env: NodeJS.ProcessEnv = {
      PATH: `${path.join(work, "bin")}:${process.env.PATH ?? ""}`,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      ...(process.env.INIT_CWD ? { INIT_CWD: process.env.INIT_CWD } : {}),
      ...(process.env.NW_TRACKER_PARALLEL_LANES ? { NW_TRACKER_PARALLEL_LANES: process.env.NW_TRACKER_PARALLEL_LANES } : {}),
      HOME: path.join(work, "home"),
      TMPDIR: path.join(work, "tmp"),
      [DOCUMENT_REPLAY_WORK_ENV]: work,
      NW_REPLAY_SERVER_PORT: String(port),
      NW_REPLAY_BLOCKED_LOG: path.join(work, "blocked.log"),
      NW_REPLAY_ANSWERS_LOG: path.join(work, "answers.jsonl"),
      NODE_OPTIONS: ["networkGuard.mjs", "recordAnswers.mjs"].map((f) => `--import=${path.join(import.meta.dirname, f)}`).join(" "),
      SERVER_URL: `http://127.0.0.1:${port}`,
      PORT: String(port),
      HOST: "127.0.0.1",
      NW_TRACKER_TEST_DB: db,
      BACKGROUND_JOBS_ENABLED: "0",
      NW_TRACKER_ROOT_DOTENV: "0",
      NW_TRACKER_SYNC_FILES_DIR: path.join(work, "sync"),
      CFRASER_CSV_DIR: path.join(work, "cfraser"),
      CFRASER_INBOX_DIR: path.join(work, "cfraser", "inbox"),
    };
    // A process group of its own: a stopped replay ends it whole, then deletes the folder (`workFolder.ts`).
    const inner = spawn("/usr/bin/sandbox-exec", ["-f", profile, process.execPath, "--import", "tsx", import.meta.filename, ...argv], { cwd: path.join(repoRoot, "ingest"), env, stdio: ["ignore", "inherit", "inherit"], detached: true });
    const code = await new Promise<number>((resolve, reject) => {
      inner.once("error", reject);
      inner.once("exit", (status) => resolve(status ?? 1));
    });
    // The wall lets nothing be written outside the work folder: the summary is carried out here.
    const summary = path.join(work, "summary.json");
    if (fs.existsSync(summary)) writeSummary(readJson(summary));
    if (code !== 0) console.error(`the replay failed (${code}); its logs are deleted with the work folder unless --keep is given. Summaries: ${out}`);
    return code;
  });
}

// -- Inside the wall ------------------------------------------------------------------------------

/**
 * Both walls refuse an address outside before any document is read; the attempt stays out of the run's
 * log. 192.0.2.1 is reserved for documentation: with no wall the attempt ends in no answer, at nobody's site.
 */
function assertWallsHold(work: string): void {
  const probe = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ["-e", 'require("node:net").connect(443, "192.0.2.1").once("connect", () => process.exit(0)).once("error", (e) => { console.log(e.code); process.exit(3); })'], { env, encoding: "utf8", timeout: 10_000 });
  const { NODE_OPTIONS: _guard, ...bare } = process.env;
  const kernel = probe(bare);
  if (kernel.status !== 3 || kernel.stdout.trim() !== "EPERM") throw new Error(`the kernel's wall does not hold: a connection to a public address ended with ${kernel.status} ${kernel.stdout.trim()}`);
  const log = path.join(work, "probe.log");
  if (probe({ ...process.env, NW_REPLAY_BLOCKED_LOG: log }).status === 0 || !fs.existsSync(log)) throw new Error("the network guard does not record a refused connection");
}

async function startServer(work: string): Promise<ChildProcess> {
  const logFd = fs.openSync(path.join(work, "server.log"), "a");
  const child = spawn(process.execPath, ["--import", "tsx", "--import", "./scripts/document-replay-fintual.ts", "src/index.ts"], { cwd: serverDir, env: process.env, stdio: ["ignore", logFd, logFd] });
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`the server ended at start: ${fs.readFileSync(path.join(work, "server.log"), "utf8").slice(-2000)}`);
    const up = await fetch(`${process.env.SERVER_URL}/api/health`).then((r) => r.ok, () => false);
    if (up) return child;
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error(`the server did not answer within two minutes: ${fs.readFileSync(path.join(work, "server.log"), "utf8").slice(-2000)}`);
}

async function replay(work: string): Promise<number> {
  const db = path.join(work, "replay.db");
  const cfraser = path.join(work, "cfraser");
  const ingestDir = path.join(repoRoot, "ingest");
  const scripts = replayScripts(readIngestScripts(ingestDir));
  const blockedLog = path.join(work, "blocked.log");
  assertWallsHold(work);
  const now = new Date();
  const today = chileDayOf(now);
  const capture = readCapture(pathArg("capture"));
  const n = numberArgs(arg);
  const dropBefore = arg("drop-before");
  if (dropBefore !== undefined && !/^\d{4}-\d{2}$/.test(dropBefore)) throw new Error("--drop-before is a month, YYYY-MM");
  const documents = selectDocuments(capture.documents, { dropBefore, ...(n.gaps === undefined ? {} : { gaps: { seed: n.gaps, olderThanYears: n.gapsOlderThan } }) }, today);
  if (flag("late") && (n.gaps === undefined || n.shuffle !== undefined)) throw new Error("--late goes with --gaps, and without --shuffle");
  const onTime = new Set(documents);
  const late = flag("late") ? selectDocuments(capture.documents, { dropBefore }, today).filter((d) => !onTime.has(d)) : [];
  const batches = late.length > 0 ? [[...documents], late] : n.shuffle === undefined ? [documents] : shuffledBatches(documents, n.shuffle, n.batches);
  documents.push(...late);
  console.log(`${documents.length} of ${capture.documents.length} document(s), in ${batches.length} arrival(s)`);
  for (const name of capture.leftOut) console.log(`left out of the capture, no rule names it: ${name}`);

  // Before the polls: a reference it cannot read costs no replay.
  const sourcesOf = (db: "reference" | "replay") =>
    serverScript("document-replay.ts", ["sources", `--of=${db}`]) as { on_file: SourceId[]; switches: Partial<Record<SourceId, boolean>>; without_reader: Record<string, Record<string, number>> };
  const reference = sourcesOf("reference");
  const inUse = sourcesInUse({ captured: capturedSwitches(capture), reference: reference.switches, onFile: new Set(reference.on_file) });
  serverScript("document-replay.ts", ["init"]);
  const server = await startServer(work);
  const digests = () => serverScript("document-replay-summary.ts", [`--db=${db}`, "--digests"]) as Record<string, string>;
  const changedTables = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((t) => a[t] !== b[t]).sort();

  /** One full poll, asked for by the server's own dispatch and reported to it. */
  const poll = async (staged: ReturnType<typeof stageDocuments>): Promise<IngestRunCompletion> => {
    const request = serverScript("document-replay.ts", ["dispatch", `--switches=${JSON.stringify(reportedSourceSwitches())}`]) as IngestRunRequest;
    const completion = await runRequestedRun(request, {
      makeRunner: (logFd) => replayStepRunner(processStepRunner({ cwd: ingestDir, scripts, logFd, env: runStepEnv(request), concurrent: true }), staged, cfraser),
      backupPassphraseStored: () => false,
    });
    await ingestClient().completeRun(request.run_id, completion);
    return completion;
  };

  /** Every arrival with its polls, until one changes nothing. `failed`: the steps an earlier import left failing. */
  const importAll = async (arrivals: readonly (readonly CapturedDocument[])[], failed: FailedSteps): Promise<{ polls: number; settled: boolean; last: FailedSteps }> => {
    fs.rmSync(cfraser, { recursive: true, force: true });
    stageSettings(capture, cfraser, now);
    let polls = 0;
    let settled = true;
    let last = failed;
    for (const [i, batch] of arrivals.entries()) {
      const staged = stageDocuments(capture, batch, cfraser);
      let before = digests();
      let still = true;
      for (let k = 0; k < MAX_POLLS_PER_BATCH && still; k++) {
        const started = Date.now();
        const completion = await poll(staged);
        polls++;
        const after = digests();
        const changed = changedTables(before, after);
        last = failedSteps(last, completion.steps ?? []);
        console.log(`arrival ${i + 1}, poll ${k + 1}: ${Math.round((Date.now() - started) / 1000)} s, ${last.size} failed step(s), ${changed.length} table(s) changed${k > 0 && changed.length > 0 ? ` (${changed.join(", ")})` : ""}`);
        still = changed.length > 0;
        before = after;
      }
      if (still) settled = false;
    }
    return { polls, settled, last };
  };

  const failure: string[] = [];
  try {
    const first = await importAll(batches, new Map());
    if (!first.settled) failure.push(`the database still changed after ${MAX_POLLS_PER_BATCH} polls without new documents`);
    const counts = serverScript("document-replay-summary.ts", [`--db=${db}`]) as ReplaySummary;
    const payloads = path.join(work, "payloads");
    const dump = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "dump-api-payloads.mjs"), `--base=${process.env.SERVER_URL}`, `--out=${payloads}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    // What it says names routes with a group's or a ticker's slug: to the screen, never into the summary.
    if (dump.status !== 0) {
      console.error(dump.stderr.slice(-500));
      failure.push("the app's routes could not be read");
    }
    const routes = dump.status === 0 ? routeStatuses(payloads) : { asked: 0, not_200: {} };
    const broken = Object.keys(routes.not_200).filter((k) => k.startsWith("5"));
    if (broken.length > 0) failure.push(`the app answered a server error: ${broken.join(", ")}`);

    let last = first.last;
    let twice: ReplaySummary = {};
    if (flag("twice")) {
      const before = digests();
      const again = await importAll([documents], first.last);
      last = again.last;
      const after = digests();
      const changed = changedTables(before, after);
      const rows = (d: Record<string, string>, t: string) => d[t]?.split(":")[0] ?? "0";
      // The conditions are messages, in no digest: a second import may raise none either.
      const second = serverScript("document-replay-summary.ts", [`--db=${db}`]) as ReplaySummary;
      const conditions = summaryDiff({ open_conditions: counts.open_conditions }, { open_conditions: second.open_conditions });
      twice = { second_import: { polls: again.polls, changed_tables: changed.map((t) => `${t} ${rows(before, t)} → ${rows(after, t)} row(s)`), changed_conditions: conditions } };
      if (!again.settled) failure.push(`the second import still changed the database after ${MAX_POLLS_PER_BATCH} polls`);
      if (conditions.length > 0) failure.push(`importing everything again changed the open conditions: ${conditions.join("; ")}`);
      if (changed.length > 0) failure.push(`importing everything again changed ${changed.length} table(s): ${changed.join(", ")}`);
    }

    const blocked = fs.existsSync(blockedLog) ? fs.readFileSync(blockedLog, "utf8").trim().split("\n") : [];
    // A host can be a person's own mail server: to the screen, never into the summary.
    if (blocked.length > 0) {
      failure.push(`${blocked.length} attempt(s) to reach a site`);
      for (const line of new Set(blocked)) console.error(`blocked: ${line}`);
    }
    failure.push(...failedStepProblems(last));
    if (counts.open_jobs !== 0) failure.push(`${String(counts.open_jobs)} job(s) left in the queue`);
    failure.push(...waitingTradeProblems(counts.waiting_trades));
    failure.push(...unprovenGoalProblems(counts.open_conditions));
    failure.push(...unbookedDocumentProblems(counts.unbooked_documents));
    const built = new Set(sourcesOf("replay").on_file);
    const coverage = captureCoverage({
      captured: capture.documents,
      replayed: documents,
      inUse,
      notBuilt: new Set(reference.on_file.filter((s) => !built.has(s))),
      answers: serverAnswers(path.join(work, "answers.jsonl")),
    });
    failure.push(...coverage.problems);
    // A kind with none is stated too.
    const kinds: Record<string, number> = Object.fromEntries(DOCUMENT_RULES.map((rule) => [rule.kind, 0]));
    for (const d of documents) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
    const summary: ReplaySummary = {
      run: {
        documents_left_out: capture.documents.length - documents.length,
        arrivals: batches.length,
        polls: first.polls,
        settled: first.settled ? "yes" : "no",
        minutes: Math.round((Date.now() - now.getTime()) / 60_000),
        // Their names are a person's own words, printed above only, but for a rule's own folder that held nothing it takes.
        capture_entries_without_a_rule: capture.leftOut.length,
        rule_folders_with_nothing_taken: capture.leftOut.filter((name) => RULE_FOLDERS.has(name)),
      },
      documents: kinds,
      document_months: documentMonths(documents),
      sources_with_nothing_captured: coverage.sources_with_nothing_captured,
      kinds_not_sent: coverage.kinds_not_sent,
      documents_never_sent: coverage.documents_never_sent,
      // The reference's: accepted, and never a problem.
      accounts_without_a_reader: reference.without_reader,
      ...counts,
      failed_steps: Object.fromEntries([...last].map(([label, f]) => [`${label} [${f.code}]`, f.polls])),
      routes,
      ...twice,
      problems: failure,
    };
    fs.writeFileSync(path.join(work, "summary.json"), JSON.stringify(summary));
  } finally {
    server.kill();
  }
  for (const f of failure) console.error(`PROBLEM: ${f}`);
  return failure.length > 0 ? 1 : 0;
}

function routeStatuses(dir: string): RouteStatuses {
  // json-ok: written by scripts/dump-api-payloads.mjs, this repo's own
  const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as { path: string; file: string; status: number }[];
  return tallyRoutes(
    index.map((r) => {
      // json-ok: written by the same script
      const { body } = r.status === 200 ? { body: null } : (JSON.parse(fs.readFileSync(path.join(dir, r.file), "utf8")) as { body?: { code?: string } | null });
      return { path: r.path, status: r.status, code: body?.code };
    })
  );
}

async function main(): Promise<number> {
  const compare = arg("compare")?.split(",");
  if (compare) {
    if (compare.length !== 2) throw new Error("--compare=<a.json>,<b.json>");
    const [a, b] = compare.map((f) => readJson(path.resolve(process.env.INIT_CWD ?? process.cwd(), f)));
    const lines = summaryDiff(a!, b!);
    console.log(lines.length === 0 ? "the same counts" : lines.join("\n"));
    return 0;
  }
  if (arg("summarize-db")) {
    assertOutFolder(pathArg("out"));
    writeSummary(serverScript("document-replay-summary.ts", [`--db=${pathArg("summarize-db")}`]) as ReplaySummary);
    return 0;
  }
  const work = process.env[DOCUMENT_REPLAY_WORK_ENV];
  return work ? replay(work) : launch();
}

process.exitCode = await main().catch((err: unknown) => {
  console.error(`FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  return 1;
});
