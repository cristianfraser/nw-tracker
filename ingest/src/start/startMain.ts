/**
 * `npm start` (repo root): a personal installation in one terminal. It starts the ingest service and
 * the server (the app's one address, the API, the scheduler), prints what is running, and stops
 * both on Ctrl+C. What it starts and why is `startPlan.ts`; the tree it keeps is `supervisor.ts`.
 *
 *
 * `npm start -- --check` prints what it would do and what is missing, and starts nothing.
 *
 * On a database with no import yet the server's scheduler asks for the first full run by itself;
 * this command only shows it. The services' own output goes to their log files under `cfraser/`.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DEFAULT_INGEST_SERVICE_PORT, DEFAULT_SERVER_PORT } from "nw-tracker-contracts";
import type { ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";
import { parsePort } from "../numberArgs.js";
import { buildLiderReader, LIDER_READER_BUILD_COMMAND, liderReaderState } from "../lider/readerEnv.js";
import { ensureDir, resolveRepoRoot } from "../paths.js";
import { foreignDescendantGroups, readProcessTable } from "../processTree.js";
import { liderSignInNeeded } from "../runner/liderState.js";
import { backupsSkip, loadSetupConfig } from "../setup/setupConfig.js";
import { planStart, startCheckLines, type ServiceSpec, type StartFacts } from "./startPlan.js";
import { statusLine } from "./status.js";
import { superviseServices, type ServiceChild } from "./supervisor.js";

const HEALTH_WAIT_MS = 180_000;
const STATUS_EVERY_MS = 5_000;
const STOP_GRACE_MS = 20_000;

const say = (line = ""): void => void process.stdout.write(`${line}\n`);
const stamp = (): string => new Date().toTimeString().slice(0, 5);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function onPath(tool: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && fs.existsSync(path.join(dir, tool)));
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

/** The marker `npm start` leaves in the build it made: the commit it was built from. */
const buildStampFile = (repoRoot: string): string => path.join(repoRoot, "client", "dist", ".nw-start-build");

const headCommit = (repoRoot: string): string => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

/** What the environment lacks of its lock, asked of its own interpreter; one that cannot answer is as unusable as a stale one. */
function pythonEnvBehind(python: string): string[] {
  const interpreter = path.join(python, ".venv", "bin", "python");
  if (!fs.existsSync(interpreter)) return [];
  const check = spawnSync(interpreter, ["-B", path.join(python, "env_lock_check.py")], { encoding: "utf8" });
  if (check.status !== 0) return [`it could not be checked: ${check.error?.message ?? check.stderr.trim().split("\n").at(-1) ?? ""}`];
  return check.stdout.split("\n").filter((line) => line !== "");
}

async function readFacts(repoRoot: string): Promise<StartFacts> {
  const dist = path.join(repoRoot, "client", "dist");
  const built = fs.existsSync(path.join(dist, "index.html"));
  const stampFile = buildStampFile(repoRoot);
  const builtFor = built && fs.existsSync(stampFile) ? fs.readFileSync(stampFile, "utf8").trim() : null;
  const python = path.join(repoRoot, "ingest", "python");
  const setup = loadSetupConfig();
  return {
    platform: process.platform,
    repoRoot,
    nodeVersion: process.versions.node,
    wantedNodeVersion: fs.readFileSync(path.join(repoRoot, ".nvmrc"), "utf8").trim(),
    setup,
    backups: backupsSkip() === null,
    databaseExists: fs.existsSync(path.join(repoRoot, "server", "data", "nw-tracker.db")),
    env: process.env,
    has: {
      dependencies: fs.existsSync(path.join(repoRoot, "node_modules", ".bin", "tsx")),
      sqlite: spawnSync(process.execPath, ["-e", 'require("better-sqlite3")(":memory:")'], { cwd: path.join(repoRoot, "server"), stdio: "ignore" }).status === 0,
      qpdf: onPath("qpdf"),
      pdftotext: onPath("pdftotext"),
      pythonEnv: fs.existsSync(path.join(python, ".venv", "bin", "python")),
      liderReader: liderReaderState(repoRoot),
      uv: onPath("uv"),
      chrome: ["/Applications", path.join(os.homedir(), "Applications")].some((dir) => fs.existsSync(path.join(dir, "Google Chrome.app"))),
    },
    liderSignInNeeded: setup?.sources.lider?.enabled === true && liderSignInNeeded(),
    pythonEnvBehind: pythonEnvBehind(python),
    portFree: {
      server: await portFree(parsePort("PORT", process.env.PORT, DEFAULT_SERVER_PORT)),
      ingest: await portFree(parsePort("INGEST_SERVICE_PORT", process.env.INGEST_SERVICE_PORT, DEFAULT_INGEST_SERVICE_PORT)),
    },
    clientBuild: !built ? "missing" : builtFor === headCommit(repoRoot) ? "current" : "stale",
    clientDistIsLink: fs.existsSync(dist) && fs.lstatSync(dist).isSymbolicLink(),
  };
}

/** Build the client the server will serve; its output is kept in a log and shown only when it fails. */
function buildClient(repoRoot: string): void {
  const logFile = path.join(ensureDir(path.join(repoRoot, "cfraser")), "client-build.log");
  say(`Building the app for this version (a minute or two; output in ${logFile})…`);
  const built = spawnSync("npm", ["run", "build", "-w", "nw-tracker-client"], { cwd: repoRoot, encoding: "utf8" });
  fs.writeFileSync(logFile, `${built.stdout ?? ""}${built.stderr ?? ""}`);
  if (built.status !== 0) throw new Error(`the app did not build (exit ${built.status}): see ${logFile}`);
  fs.writeFileSync(buildStampFile(repoRoot), `${headCommit(repoRoot)}\n`);
}

function spawnService(spec: ServiceSpec): ServiceChild {
  ensureDir(path.dirname(spec.logFile));
  const log = fs.openSync(spec.logFile, "a");
  // A group of its own: the terminal's Ctrl+C reaches this process only, which stops the services in order.
  const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: spec.env, stdio: ["ignore", log, log], detached: true });
  fs.closeSync(log);
  if (child.pid === undefined) throw new Error(`the ${spec.label} could not be started (${spec.command})`);
  return { pid: child.pid, onExit: (listener) => void child.once("exit", listener) };
}

function signalGroup(group: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-group, signal);
  } catch (err) {
    // ESRCH: the group is gone. EPERM: macOS's answer for a group with only zombies left.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw err;
  }
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    // Not up yet, or restarting: the caller asks again.
    return null;
  }
}

async function main(): Promise<number> {
  const repoRoot = resolveRepoRoot();
  const facts = await readFacts(repoRoot);
  const plan = planStart(facts);
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check");
  // A mistyped --check must not start a real import.
  if (unknown.length > 0) throw new Error(`npm start takes only --check (got ${unknown.join(" ")})`);
  if (args.includes("--check")) {
    for (const line of startCheckLines(facts)) say(line);
    return plan.ok ? 0 : 1;
  }
  if (!plan.ok) {
    say("nw-tracker cannot start yet:");
    for (const problem of plan.problems) say(`  - ${problem}`);
    return 1;
  }
  if (plan.buildClient) buildClient(repoRoot);
  if (plan.buildLiderReader) {
    const why = facts.has.liderReader === "missing" ? "is missing, so it is installed now" : "was installed from other versions, so it is installed again";
    say(`Lider BCI is on and what reads its site ${why}: the app starts once that ends.`);
    try {
      buildLiderReader({ say, repoRoot });
    } catch (err) {
      // One source's reader: the rest starts without it, and its step says the same until it is there.
      say(`It was not installed: ${err instanceof Error ? err.message : String(err)}`);
      const meanwhile = liderReaderState(repoRoot) === "missing" ? "Lider BCI is not read until it is." : "What was installed before is back in place, and Lider BCI is read with it if its browser is still there.";
      say(`${meanwhile} The next npm start tries again, or run it alone: ${LIDER_READER_BUILD_COMMAND}`);
    }
  }

  say("Starting nw-tracker (this computer only, nothing listens beyond 127.0.0.1):");
  for (const service of plan.services) say(`  - ${service.label}; log: ${service.logFile}`);
  say(`  Sources on:  ${plan.sources.on.join(", ") || "none"}`);
  say(`  Sources off: ${plan.sources.off.join(", ") || "none"} (change with npm run setup)`);
  for (const line of plan.waitsForYou) say(`  ${line}`);
  say(`  Backups off this computer: ${plan.backups ? "on" : "off"} (README, "Backups")`);

  const supervisor = superviseServices(plan.services, {
    spawn: spawnService,
    signalGroup,
    descendantGroups: (group) => {
      const rows = readProcessTable();
      // This process's own group (npm's, the terminal's foreground one) is never signalled.
      const own = rows.find((row) => row.pid === process.pid)?.pgid ?? process.pid;
      return foreignDescendantGroups(rows, group, own);
    },
    say,
    sleep,
    graceMs: STOP_GRACE_MS,
  });
  let stopRequested = false;
  const requestStop = (): void => {
    if (stopRequested) return;
    stopRequested = true;
    say();
    say("Stopping (a run in progress is cut short and starts again at the next start)…");
    void supervisor.stop();
  };
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);
  let ended = false;
  void supervisor.done.then(() => (ended = true));

  const upBy = Date.now() + HEALTH_WAIT_MS;
  let up = false;
  while (!ended && !stopRequested && !up && Date.now() < upBy) {
    up = (await fetchJson<{ ok: boolean }>(plan.healthUrl))?.ok === true;
    if (!up) await sleep(1_000);
  }
  if (!up && !ended && !stopRequested) {
    say(`The server did not answer within ${HEALTH_WAIT_MS / 1000} s: stopping. Its log: ${plan.services.find((s) => s.name === "server")?.logFile}`);
    await supervisor.stop();
    await supervisor.done;
    return 1;
  }
  if (up) {
    say();
    say(`  nw-tracker is running. Open:  ${plan.url}`);
    say("  Press Ctrl+C here to stop everything.");
    say();
  }
  let last = "";
  let firstImportSaid = false;
  while (!ended && !stopRequested) {
    const feed = await fetchJson<ActivityFeedResponse>(plan.feedUrl);
    if (feed !== null) {
      if (feed.first_import && !firstImportSaid) {
        firstImportSaid = true;
        say("First import: nothing has been read yet. The exchange rates load first, then your mail is read from");
        say("its beginning, its documents are imported, and the sites you switched on are signed in to. A large mailbox");
        say("takes several runs; the app fills in as it goes (its Activity page shows each step).");
        say("A site that needs you (a code, a passkey, a check) fails its step and shows under \"Needs attention\" in the app.");
      }
      const line = statusLine(feed);
      if (line !== last) say(`[${stamp()}] ${line}`);
      last = line;
    }
    await sleep(STATUS_EVERY_MS);
  }
  const code = await supervisor.done;
  say(code === 0 ? "Stopped." : "Stopped after a failure.");
  return code;
}

process.exitCode = await main();
