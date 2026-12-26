import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { processAlive, withFileLockSync } from "../fileLock.js";
import { ensureDir, resolveRepoRoot } from "../paths.js";

/**
 * The Python environment of Lider BCI's reader (`python/lider_bci_fetch.py`): Scrapling and its own
 * browser, apart from the parsers' `python/.venv` and needed only where that source is on. `npm run
 * setup` builds it when Lider is answered yes and `npm start` when it is missing, so nobody runs a
 * build by hand; `npm run build:lider-reader -w nw-tracker-ingest` is the same build alone.
 *
 * The packages are the ones `python/lider-reader.lock` states, and the browser is the revision its
 * patchright names. A build leaves the lock's hash inside the environment, and an environment without
 * that hash (another lock, or built by hand) is not current: the three commands above build it again.
 * A run of the reader never asks: it reads with whatever environment is there.
 *
 * A marker beside it holds the number of the process that is building it. A build that is killed leaves
 * both the marker and an interpreter without its packages, which must not count as ready: the reader
 * itself refuses to start beside a marker (`EXIT_NOT_INSTALLED`, lider_bci_fetch.py). An environment
 * built by hand never had a marker. A working environment is set aside while its successor is built, and
 * comes back when that build fails. Its browser may not: the browser lives outside the environment, and
 * installing another revision may remove the one the old packages launch.
 */

/** What a person runs when a step finds no reader. */
export const LIDER_READER_BUILD_COMMAND = "npm run build:lider-reader -w nw-tracker-ingest";

const VENV = ".scrapling-venv";
const PREVIOUS = `${VENV}.previous`;
const LOCK = "lider-reader.lock";
/** Inside the environment, so it goes wherever the environment goes. */
const STAMP = "lock.sha256";

/** The commands of a build, run in order in `ingest/python`. */
const BUILD: readonly { what: string; command: readonly [string, ...string[]] }[] = [
  { what: "Python 3.13", command: ["uv", "venv", "--python", "3.13", VENV] },
  { what: "its packages", command: ["uv", "pip", "sync", "--python", `${VENV}/bin/python`, "--require-hashes", LOCK] },
  { what: "its browser", command: [`${VENV}/bin/patchright`, "install", "chromium"] },
];

const pythonFolder = (repoRoot: string): string => path.join(repoRoot, "ingest", "python");
const markerFile = (repoRoot: string): string => path.join(pythonFolder(repoRoot), `${VENV}.building`);

const hasInterpreter = (repoRoot: string): boolean => fs.existsSync(path.join(pythonFolder(repoRoot), VENV, "bin", "python"));
const lockHash = (repoRoot: string): string => createHash("sha256").update(fs.readFileSync(path.join(pythonFolder(repoRoot), LOCK))).digest("hex");

/**
 * `missing`: the reader cannot run here. `outdated`: it runs, from an environment that was not built from
 * this lock. `current`: built from it.
 */
export type LiderReaderState = "missing" | "outdated" | "current";

export function liderReaderState(repoRoot: string = resolveRepoRoot()): LiderReaderState {
  if (!hasInterpreter(repoRoot) || fs.existsSync(markerFile(repoRoot))) return "missing";
  const stamp = path.join(pythonFolder(repoRoot), VENV, STAMP);
  return fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === lockHash(repoRoot) ? "current" : "outdated";
}

/** How long one command may take: a download that hangs must not keep `npm start` from starting the app. */
const COMMAND_TIMEOUT_MS = 15 * 60_000;
/** No build lasts this long: past it the process a marker names is another that took its number. */
const BUILD_MAX_MS = BUILD.length * COMMAND_TIMEOUT_MS;

/** Run one command in `cwd` with its output appended to `logFile`: its exit status, `ENOENT` when there is no such program, `ETIMEDOUT` when it was ended at its limit. */
export type BuildRunner = (command: readonly [string, ...string[]], cwd: string, logFile: string) => number | "ENOENT" | "ETIMEDOUT";

const runLogged: BuildRunner = ([program, ...args], cwd, logFile) => {
  const log = fs.openSync(logFile, "a");
  try {
    // Relative to `cwd`: spawn looks a relative program up in this process's folder on some platforms.
    const file = program.includes("/") ? path.join(cwd, program) : program;
    const ran = spawnSync(file, args, { cwd, stdio: ["ignore", log, log], timeout: COMMAND_TIMEOUT_MS });
    const code = (ran.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ETIMEDOUT") return code;
    if (ran.error) throw ran.error;
    return ran.status ?? 1;
  } finally {
    fs.closeSync(log);
  }
};

/**
 * Put this process's number in the marker and set a working environment aside; false when the environment
 * is current after all. Throws while another process builds it.
 */
function claimBuild(repoRoot: string): boolean {
  const marker = markerFile(repoRoot);
  return withFileLockSync(marker, () => {
    const state = liderReaderState(repoRoot);
    if (state === "current") return false;
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, "utf8"));
      const age = Date.now() - fs.statSync(marker).mtimeMs;
      if (Number.isInteger(pid) && pid > 0 && age < BUILD_MAX_MS && processAlive(pid)) throw new Error(`another command is installing it already (process ${pid})`);
    }
    fs.writeFileSync(marker, String(process.pid));
    // Moved back to the same path it runs again. After a killed build the one set aside is still there, and stays.
    if (state === "outdated") {
      const previous = path.join(pythonFolder(repoRoot), PREVIOUS);
      fs.rmSync(previous, { recursive: true, force: true });
      fs.renameSync(path.join(pythonFolder(repoRoot), VENV), previous);
    }
    return true;
  });
}

const FAILURES = { ENOENT: "no such program", ETIMEDOUT: `not done after ${COMMAND_TIMEOUT_MS / 60_000} min` } as const;

/** Build the environment when it is not current; it downloads Python packages and a browser, and blocks until it ends. Throws, naming the cause, when it does not end well. */
export function buildLiderReader(opts: { say: (line: string) => void; repoRoot?: string; run?: BuildRunner }): void {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  if (liderReaderState(repoRoot) === "current" || !claimBuild(repoRoot)) return;
  const run = opts.run ?? runLogged;
  const cwd = pythonFolder(repoRoot);
  const venv = path.join(cwd, VENV);
  const previous = path.join(cwd, PREVIOUS);
  try {
    // Read before the build: the stamp says what was installed, not what the file says afterwards.
    const hash = lockHash(repoRoot);
    const logFile = path.join(ensureDir(path.join(repoRoot, "cfraser")), "lider-reader-build.log");
    opts.say(`Installing the reader of Lider BCI's site: it downloads Python packages and a browser (once, a few minutes; output in ${logFile})…`);
    fs.writeFileSync(logFile, "");
    fs.rmSync(venv, { recursive: true, force: true });
    for (const [i, { what, command }] of BUILD.entries()) {
      opts.say(`  ${i + 1} of ${BUILD.length}: ${what}`);
      const status = run(command, cwd, logFile);
      if (status === "ENOENT" && command[0] === "uv") throw new Error("uv is not installed (brew install uv)");
      if (status !== 0) throw new Error(`«${command.join(" ")}» failed (${typeof status === "string" ? FAILURES[status] : `exit ${status}`}): see ${logFile}`);
    }
    fs.writeFileSync(path.join(venv, STAMP), hash);
  } catch (err) {
    // Nothing half built is left, and the marker goes last: this process may live on (`npm start`), and would read as building it.
    fs.rmSync(venv, { recursive: true, force: true });
    if (fs.existsSync(previous)) fs.renameSync(previous, venv);
    fs.rmSync(markerFile(repoRoot));
    throw err;
  }
  // The marker first: killed in between, a finished environment must not read as half built, nor a half deleted one come back.
  fs.rmSync(markerFile(repoRoot));
  fs.rmSync(previous, { recursive: true, force: true });
}
