import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INGEST_RUN_STEP_LINE_MAX,
  INGEST_RUN_STEP_NOTICES_MAX,
  INGEST_RUN_STEP_PROBLEMS_MAX,
  type IngestRunStep,
} from "nw-tracker-contracts";
import { readStepResult, STEP_RESULT_ENV, type StepResult } from "../stepResult.js";
import { KILL_GRACE_MS, stepTimeoutMs } from "./stepTimeouts.js";

/**
 * Steps of a run: each is one ingest command; a failure is recorded and the run goes on (one bank
 * being down still lets the rest import); every step's label, outcome and duration end up in the
 * run report. What a step found — documents staged, rows written, listings to read — comes back
 * as its `StepResult`, never from its printed output.
 */

/**
 * One ingest command: a script of `ingest/package.json` and its arguments, run in `ingest/`, and
 * the time it may take (`stepTimeouts.ts`) before the runner kills it.
 */
export type IngestCommand = { script: string; args: readonly string[]; timeoutMs: number };

export function ingest(script: string, ...args: string[]): IngestCommand {
  return { script, args, timeoutMs: stepTimeoutMs(script) };
}

/** A server task (`contracts/tasks.ts`), through the ingest command that asks for it. */
export function serverTask(task: string, ...args: string[]): IngestCommand {
  return ingest("server-task", task, ...args);
}

/** The exit status recorded for a step the runner killed at its time limit (the `timeout` command's). */
export const STEP_TIMEOUT_EXIT_CODE = 124;

/**
 * `code`: the command's exit status (0 = ok), for a command whose failures say different things.
 * `timedOut`: the runner killed it at its time limit (never `ok`; `code` is {@link STEP_TIMEOUT_EXIT_CODE}).
 */
export type StepOutcome = { ok: boolean; code: number; timedOut: boolean; result: StepResult };

export interface StepRunner {
  /** Run one command, record it as a step, and return whether it passed and what it reported. */
  step(label: string, command: IngestCommand): Promise<StepOutcome>;
  /** A line in the run log that is not a step (a skip and its reason). */
  note(message: string): void;
  readonly steps: IngestRunStep[];
}

/**
 * A step as the run report carries it (`ingestRunStepSchema`): its problems only when it failed,
 * its notices whatever its outcome, each list bounded as the schema bounds it — the notices past the
 * bound folded into one closing line, so a burst stays one message and says how many it left out.
 * An empty list is left out: a run without notices is a report an older server still accepts.
 */
export function runStepRecord(
  label: string,
  ok: boolean,
  seconds: number,
  result: StepResult,
  timedOutAfterMs: number | null = null
): IngestRunStep {
  const line = (text: string) => text.slice(0, INGEST_RUN_STEP_LINE_MAX);
  // The line that says why a killed step ended comes before what the step itself reported.
  const timeoutLine = timedOutAfterMs != null ? [`timed out after ${formatTimeout(timedOutAfterMs)}`] : [];
  const problems = !ok ? [...timeoutLine, ...(result.problems ?? [])].slice(0, INGEST_RUN_STEP_PROBLEMS_MAX).map(line) : [];
  const all = result.notices ?? [];
  const notices =
    all.length <= INGEST_RUN_STEP_NOTICES_MAX
      ? all.map(line)
      : [
          ...all.slice(0, INGEST_RUN_STEP_NOTICES_MAX - 1).map(line),
          `… and ${all.length - (INGEST_RUN_STEP_NOTICES_MAX - 1)} more notice(s): see the run log`,
        ];
  return {
    label,
    ok,
    seconds,
    ...(problems.length > 0 ? { problems } : {}),
    ...(notices.length > 0 ? { notices } : {}),
    ...(timedOutAfterMs != null ? { timed_out: true as const } : {}),
  };
}

function formatTimeout(ms: number): string {
  const minutes = ms / 60_000;
  return minutes >= 1 ? `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min` : `${Math.round(ms / 1000)} s`;
}

/** `ingest/package.json`'s scripts: the command line each step runs. */
export function readIngestScripts(cwd: string): Record<string, string> {
  const parsed = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  return parsed.scripts ?? {};
}

/** POSIX single-quoting: the argument reaches the script as one word, whatever it holds. */
export function shellQuote(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * The shell command line of a step: the script's own command string with the arguments quoted
 * after it (what `npm run <script> -- <args>` runs, without npm). An unknown script throws.
 */
export function stepCommandLine(scripts: Record<string, string>, command: Pick<IngestCommand, "script" | "args">): string {
  const body = scripts[command.script];
  if (body === undefined) throw new Error(`unknown ingest script "${command.script}" (not in ingest/package.json scripts)`);
  return [body, ...command.args.map(shellQuote)].join(" ");
}

/** `[YYYY-MM-DD HH:MM:SS] message` in local time, the run logs' format. */
export function logStamp(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `[${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}]`;
}

/**
 * Commands run in the ingest package (`cwd`) with their output appended to `logFd`. Each runs as
 * `/bin/sh -c` of its script's command string, in its own process group, with the package's and
 * the repo's `node_modules/.bin` on the PATH; at its time limit the whole group gets SIGTERM, then
 * SIGKILL after `killGraceMs`. `scripts` is `ingest/package.json`'s unless handed in (tests).
 */
export function processStepRunner(opts: {
  cwd: string;
  logFd: number;
  env?: NodeJS.ProcessEnv;
  scripts?: Record<string, string>;
  killGraceMs?: number;
}): StepRunner {
  const steps: IngestRunStep[] = [];
  const scripts = opts.scripts ?? readIngestScripts(opts.cwd);
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const write = (text: string) => fs.writeSync(opts.logFd, text);
  const note = (message: string) => write(`${logStamp()} ${message}\n`);
  const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-ingest-steps-"));
  const baseEnv = opts.env ?? process.env;
  const binDirs = [path.join(opts.cwd, "node_modules", ".bin"), path.join(opts.cwd, "..", "node_modules", ".bin")];
  const stepPath = [...binDirs, ...(baseEnv.PATH ? [baseEnv.PATH] : [])].join(path.delimiter);
  return {
    steps,
    note,
    async step(label, command) {
      const started = Date.now();
      note(`=== ${label}`);
      const resultFile = path.join(resultDir, `${steps.length + 1}.json`);
      const commandLine = stepCommandLine(scripts, command);
      let timedOut = false;
      const code = await new Promise<number>((resolve) => {
        const child = spawn("/bin/sh", ["-c", commandLine], {
          cwd: opts.cwd,
          env: { ...baseEnv, PATH: stepPath, [STEP_RESULT_ENV]: resultFile },
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
        // Runs inside timers and event handlers: a throw there would kill the service mid-run, so
        // an unexpected error is written to the run log and the step still ends (by its limit or
        // the hard kill). ESRCH: the group is already gone, nothing left to kill.
        const killGroup = (signal: NodeJS.Signals) => {
          if (child.pid == null) return;
          try {
            process.kill(-child.pid, signal);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") note(`could not send ${signal} to the step's process group: ${String(err)}`);
          }
        };
        let hardKill: NodeJS.Timeout | undefined;
        const scheduleHardKill = (why: string) => {
          if (hardKill) return;
          hardKill = setTimeout(() => {
            note(`${why}: SIGKILL to its process group`);
            killGroup("SIGKILL");
          }, killGraceMs);
        };
        const limit = setTimeout(() => {
          timedOut = true;
          note(`step timed out after ${formatTimeout(command.timeoutMs)}: SIGTERM to its process group`);
          killGroup("SIGTERM");
          scheduleHardKill("step still alive after SIGTERM");
        }, command.timeoutMs);
        // The step's own process ended: whatever it left in its group (a browser helper, a
        // grandchild) would hold the output pipes open and keep `close` from firing until the
        // limit, recording a finished step as timed out. Nothing a step starts is meant to outlive
        // it, so the rest of the group is ended too.
        child.on("exit", () => {
          killGroup("SIGTERM");
          scheduleHardKill("step's leftover processes still alive after SIGTERM");
        });
        const onData = (buf: Buffer) => write(buf.toString("utf8"));
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.on("error", (err) => {
          clearTimeout(limit);
          clearTimeout(hardKill);
          note(`could not start: ${err.message}`);
          resolve(127);
        });
        // `close` waits for the output pipes, which a surviving grandchild holds open: the group
        // kill reaches it. Whatever is still in the group then (a member that ignored SIGTERM with
        // its output detached) is killed outright.
        child.on("close", (exitCode, signal) => {
          clearTimeout(limit);
          clearTimeout(hardKill);
          killGroup("SIGKILL");
          resolve(timedOut ? STEP_TIMEOUT_EXIT_CODE : (exitCode ?? (signal ? 128 : 1)));
        });
      });
      const seconds = Math.round((Date.now() - started) / 1000);
      const ok = code === 0 && !timedOut;
      note(timedOut ? `*** TIMED OUT: ${label}` : ok ? `--- ok: ${label}` : `*** FAILED (${code}): ${label}`);
      const result = readStepResult(resultFile);
      steps.push(runStepRecord(label, ok, seconds, result, timedOut ? command.timeoutMs : null));
      fs.rmSync(resultFile, { force: true });
      return { ok, code, timedOut, result };
    },
  };
}
