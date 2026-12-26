import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveRepoRoot } from "../paths.js";

/**
 * The Python environment of Lider BCI's reader (`python/lider_bci_fetch.py`): Scrapling and its own
 * browser, apart from the parsers' `python/.venv` and needed only where that source is on. `npm run
 * setup` builds it when Lider is answered yes and `npm start` when it is missing, so nobody runs a
 * build by hand; `npm run build:lider-reader -w nw-tracker-ingest` is the same build alone.
 *
 * A marker beside it stands while it is being built: one cut short leaves an interpreter without its
 * packages, which must not count as ready. An environment built before the marker existed has none.
 */

/** What a person runs when a step finds no reader. */
export const LIDER_READER_BUILD_COMMAND = "npm run build:lider-reader -w nw-tracker-ingest";

const VENV = ".scrapling-venv";

/** The commands of a build, run in order in `ingest/python`. */
const BUILD: readonly (readonly [string, ...string[]])[] = [
  ["uv", "venv", "--python", "3.13", VENV],
  ["uv", "pip", "install", "--python", `${VENV}/bin/python`, "scrapling[fetchers]"],
  [`${VENV}/bin/patchright`, "install", "chromium"],
];

const pythonFolder = (repoRoot: string): string => path.join(repoRoot, "ingest", "python");
const markerFile = (repoRoot: string): string => path.join(pythonFolder(repoRoot), `${VENV}.building`);

export function liderReaderReady(repoRoot: string = resolveRepoRoot()): boolean {
  return fs.existsSync(path.join(pythonFolder(repoRoot), VENV, "bin", "python")) && !fs.existsSync(markerFile(repoRoot));
}

/** Run one command in `cwd` with its output appended to `logFile`: its exit status, or `ENOENT` when there is no such program. */
export type BuildRunner = (command: readonly [string, ...string[]], cwd: string, logFile: string) => number | "ENOENT";

const runLogged: BuildRunner = ([program, ...args], cwd, logFile) => {
  const log = fs.openSync(logFile, "a");
  try {
    // Relative to `cwd`: spawn looks a relative program up in this process's folder on some platforms.
    const file = program.includes("/") ? path.join(cwd, program) : program;
    const ran = spawnSync(file, args, { cwd, stdio: ["ignore", log, log] });
    if ((ran.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "ENOENT";
    if (ran.error) throw ran.error;
    return ran.status ?? 1;
  } finally {
    fs.closeSync(log);
  }
};

/** Build the environment when it is not ready; it downloads Python packages and a browser. Throws, naming the cause, when it does not end well. */
export function buildLiderReader(opts: { say: (line: string) => void; repoRoot?: string; run?: BuildRunner }): void {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  if (liderReaderReady(repoRoot)) return;
  const run = opts.run ?? runLogged;
  const cwd = pythonFolder(repoRoot);
  const logFile = path.join(ensureDir(path.join(repoRoot, "cfraser")), "lider-reader-build.log");
  opts.say(`Installing the reader of Lider BCI's site (once, a few minutes; output in ${logFile})…`);
  fs.writeFileSync(logFile, "");
  fs.writeFileSync(markerFile(repoRoot), "");
  fs.rmSync(path.join(cwd, VENV), { recursive: true, force: true });
  for (const command of BUILD) {
    const status = run(command, cwd, logFile);
    if (status === "ENOENT" && command[0] === "uv") throw new Error("uv is not installed (brew install uv)");
    if (status !== 0) throw new Error(`«${command.join(" ")}» failed (${status === "ENOENT" ? "no such program" : `exit ${status}`}): see ${logFile}`);
  }
  fs.rmSync(markerFile(repoRoot));
}
