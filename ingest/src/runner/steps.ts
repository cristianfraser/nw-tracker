import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INGEST_RUN_STEP_LINE_MAX,
  INGEST_RUN_STEP_NOTICES_MAX,
  INGEST_RUN_STEP_PROBLEMS_MAX,
  type IngestKeyedNotices,
  type IngestRunStep,
  type IngestRunStepFailure,
  type IngestStepFailureClass,
} from "nw-tracker-contracts";
import type { SourceId } from "nw-tracker-contracts";
import { readStepResult, STEP_RESULT_ENV, type StepResult } from "../stepResult.js";
import { KILL_GRACE_MS } from "./stepTimeouts.js";
import { foreignDescendantGroups, readProcessTable } from "../processTree.js";
import { logStamp } from "../log.js";
import { redactUrlsIn } from "../redactUrl.js";

/**
 * What a step holds while it runs (its atom's, `atoms.ts`). The lanes (`lanes.ts`) run at most one
 * step at a time per exclusive resource — a bank session, the inbox folder, a portal; Gmail, HTTP
 * and the server are shared.
 */
export type AtomResource =
  | "gmail"
  | "santander-session"
  | "lider-session"
  | `portal:${string}`
  | "http"
  | "inbox"
  | "server";

/**
 * Steps of a run: each is one ingest command; a failure is recorded and the run goes on (one bank
 * being down still lets the rest import); every step's label, outcome and duration end up in the
 * run report. What a step found — documents staged, rows written, listings to read — comes back
 * as its `StepResult`, never from its printed output.
 */

/**
 * One ingest command: a script of `ingest/package.json` and its arguments, run in `ingest/`, and
 * the time it may take (its atom's, `atoms.ts`) before the runner kills it.
 */
export type IngestCommand = {
  script: string;
  args: readonly string[];
  timeoutMs: number;
  /** What the step holds while it runs (its atom's): the lanes take the exclusive ones in turn (`lanes.ts`). */
  resource?: AtomResource;
  /** `log`: this step's failure is quiet (its atom's): recorded in the run's log, never badged (`dailyRunLog.ts`). */
  failure?: "log";
  /**
   * The failure class an exit status of the command states (its atom's): a script that cannot
   * report a step result says it by its exit code (Lider BCI's fetcher exits 3 when a person has to
   * sign in). A class the command reported itself wins.
   */
  exitClasses?: Readonly<Record<number, IngestStepFailureClass>>;
  /** What an exit status of the command says went wrong, with its fix, for one that cannot report it: listed as the failed step's first problem. */
  exitProblems?: Readonly<Record<number, string>>;
  /** The exit status that says the bank's login is latched off: what `login_latched` says in a step result. */
  latchedExitCode?: number;
};

/** The exit status recorded for a step the runner killed at its time limit (the `timeout` command's). */
export const STEP_TIMEOUT_EXIT_CODE = 124;

/**
 * `code`: the command's exit status (0 = ok), for a command whose failures say different things.
 * `timedOut`: the runner killed it at its time limit (never `ok`; `code` is {@link STEP_TIMEOUT_EXIT_CODE}).
 */
export type StepOutcome = {
  ok: boolean;
  code: number;
  timedOut: boolean;
  result: StepResult;
  record: IngestRunStep;
  /** The step did not run, and why: its source is switched off (`runAtom`), or the runner left it out. Recorded as a skip, never as a step; `record` is in no report. */
  skipped?: string;
};

/** The run log's line for a step a gate left out. */
export function skipLine(label: string, reason: string): string {
  return `=== ${label} (skipped — ${reason})`;
}

export interface StepRunner {
  /**
   * Run one command, record it as a step (`record`, also pushed on `steps`), and return whether it
   * passed and what it reported.
   */
  step(label: string, command: IngestCommand): Promise<StepOutcome>;
  /** A line in the run log that is not a step. */
  note(message: string): void;
  /**
   * A step a gate leaves out on purpose, and why: a `=== <label> (skipped — <reason>)` line in the
   * run log, and, inside a unit, an entry of the unit's `skipped` in the run's shape. Never a step.
   * `source`: the source whose switch is the gate, which the server settles that unit's conditions by.
   */
  skip(label: string, reason: string, source?: SourceId): void;
  readonly steps: IngestRunStep[];
}

/**
 * A step as the run report carries it (`ingestRunStepSchema`): its problems only when it failed,
 * its notices whatever its outcome, each list bounded as the schema bounds it — the notices past the
 * bound folded into one closing line, so a burst stays one message and says how many it left out.
 * An empty list is left out: a run without notices is a report an older server still accepts.
 * Every text is redacted here (`redactUrl.ts`), the one place a step's words pass on their way to the
 * server, whose history, conditions and notifications store them.
 */
export function runStepRecord(
  label: string,
  ok: boolean,
  seconds: number,
  result: StepResult,
  timedOutAfterMs: number | null = null,
  quietFailure = false,
  exitClass: IngestStepFailureClass | null = null
): IngestRunStep {
  // A latched login is the bank-login condition's, whatever the atom declares; a timeout stays loud.
  const failure: IngestRunStepFailure | null = ok ? null : result.login_latched && timedOutAfterMs == null ? "latched" : quietFailure ? "log" : null;
  // What the failure is, as its source said (`stepFailure.ts`), else its exit status: never on a step
  // the runner killed (what the command said before is not why it ended), and left out unclassified.
  const reported = result.failure_class ?? exitClass ?? undefined;
  const failureClass = !ok && timedOutAfterMs == null && reported !== undefined && reported !== "unclassified" ? reported : null;
  const line = (text: string) => redactUrlsIn(text).slice(0, INGEST_RUN_STEP_LINE_MAX);
  // The line that says why a killed step ended comes before what the step itself reported.
  const timeoutLine = timedOutAfterMs != null ? [`timed out after ${formatTimeout(timedOutAfterMs)}`] : [];
  const problems = !ok ? [...timeoutLine, ...(result.problems ?? [])].slice(0, INGEST_RUN_STEP_PROBLEMS_MAX).map(line) : [];
  const bounded = (all: readonly string[], what: string): string[] =>
    all.length <= INGEST_RUN_STEP_NOTICES_MAX
      ? all.map(line)
      : [
          ...all.slice(0, INGEST_RUN_STEP_NOTICES_MAX - 1).map(line),
          `… and ${all.length - (INGEST_RUN_STEP_NOTICES_MAX - 1)} more ${what}: see the run log`,
        ];
  const notices = bounded(result.notices ?? [], "notice(s)");
  const logged = bounded(result.logged ?? [], "line(s)");
  // A count only from a step that reported one; an import that found nothing staged counts zero.
  const counted = result.staged !== undefined || result.inserted !== undefined;
  const found = counted ? (result.staged ?? 0) + (result.inserted ?? 0) : result.nothing_to_do !== undefined ? 0 : undefined;
  return {
    label,
    ok,
    seconds,
    ...(ok && found !== undefined ? { found } : {}),
    ...(ok && result.nothing_to_do !== undefined ? { nothing: line(result.nothing_to_do) } : {}),
    ...(result.first_read ? { first_read: result.first_read } : {}),
    ...(problems.length > 0 ? { problems } : {}),
    ...(notices.length > 0 ? { notices } : {}),
    ...(logged.length > 0 ? { logged } : {}),
    ...(timedOutAfterMs != null ? { timed_out: true as const } : {}),
    // Only on a failed step: a report where the step passed is the same as before the field.
    ...(failure ? { failure } : {}),
    // Only on a failed step, and only when classified (the skew rule of `failure`).
    ...(failureClass ? { failure_class: failureClass } : {}),
    // Left out when the step judged none (the skew rule of `notices`).
    ...(result.keyed_notices ? { keyed_notices: boundedKeyedNotices(result.keyed_notices, line) } : {}),
  };
}

/** The keyed notices within the report's bounds: each text cut to a line, at most the notice bound (the rest in the run log). */
function boundedKeyedNotices(k: IngestKeyedNotices, line: (text: string) => string): IngestKeyedNotices {
  // The scopes travel with the judgment: without them a step that looked at some subjects would end the others' notices.
  return {
    families: k.families,
    ...(k.scopes ? { scopes: k.scopes } : {}),
    notices: k.notices.slice(0, INGEST_RUN_STEP_NOTICES_MAX).map((n) => ({ ...n, text: line(n.text), ...(n.facts ? { facts: n.facts.map(redactUrlsIn) } : {}) })),
  };
}

function formatTimeout(ms: number): string {
  const minutes = ms / 60_000;
  return minutes >= 1 ? `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min` : `${Math.round(ms / 1000)} s`;
}

/** `ingest/package.json`'s scripts: the command line each step runs. */
export function readIngestScripts(cwd: string): Record<string, string> {
  // json-ok: ingest/package.json, a committed file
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

/**
 * Commands run in the ingest package (`cwd`) with their output appended to `logFd`. Each runs as
 * `/bin/sh -c` of its script's command string, in its own process group, with the package's and
 * the repo's `node_modules/.bin` on the PATH; at its time limit the whole group gets SIGTERM, then
 * SIGKILL after `killGraceMs`, and so does every process group its processes started (a browser
 * leads one of its own, which a signal to the step's group never reaches). `scripts` is
 * `ingest/package.json`'s unless handed in (tests).
 */
export function processStepRunner(opts: {
  cwd: string;
  logFd: number;
  env?: NodeJS.ProcessEnv;
  scripts?: Record<string, string>;
  killGraceMs?: number;
  /**
   * Steps may run at the same time (parallel lanes): each step's output is kept and written to the
   * log as one block when it ends, after the `=== <label>` line written when it starts (so a hung
   * step shows in the log). Off: output goes to the log line by line. Either way its addresses are
   * redacted: an uncaught error's trace and a Python library's own lines pass no `log()`.
   */
  concurrent?: boolean;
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
  // One result file per step started: a count of finished steps would hand two steps running at once the same file.
  let started = 0;
  return {
    steps,
    note,
    skip: (label, reason) => note(skipLine(label, reason)),
    async step(label, command) {
      const startedAt = Date.now();
      const seq = ++started;
      note(opts.concurrent ? `=== ${label} (started; its output follows when it ends)` : `=== ${label}`);
      const resultFile = path.join(resultDir, `${seq}.json`);
      // Raw bytes: decoding chunk by chunk would split a character a chunk boundary cuts (an accent).
      const output: Buffer[] = [];
      const stepNote = (message: string) => note(opts.concurrent ? `${label}: ${message}` : message);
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
        const sendToGroup = (group: number, signal: NodeJS.Signals, quiet: readonly string[]) => {
          try {
            process.kill(-group, signal);
          } catch (err) {
            if (!quiet.includes((err as NodeJS.ErrnoException).code ?? "")) stepNote(`could not send ${signal} to process group ${group}: ${String(err)}`);
          }
        };
        const killGroup = (signal: NodeJS.Signals, quiet: readonly string[] = ["ESRCH"]) => {
          if (child.pid != null) sendToGroup(child.pid, signal, quiet);
        };
        // The process groups the step's processes started (Playwright's Chrome leads its own), found
        // by walking the step's tree while it is whole: once the step's node is killed its Chrome is
        // reparented to launchd and nothing links it to the step. Kept for the rest of the step, so
        // a later kill still reaches a group the walk can no longer see.
        const foreignGroups = new Set<number>();
        const findForeignGroups = () => {
          if (child.pid == null) return;
          try {
            const rows = readProcessTable();
            // The runner's own group is never one of them, whatever the tree says.
            const runnerGroup = rows.find((r) => r.pid === process.pid)?.pgid ?? process.pid;
            for (const group of foreignDescendantGroups(rows, child.pid, runnerGroup)) {
              if (!foreignGroups.has(group)) stepNote(`the step started process group ${group}: it is ended with the step`);
              foreignGroups.add(group);
            }
          } catch (err) {
            stepNote(`could not list the step's processes: ${String(err)}`);
          }
        };
        const killForeignGroups = (signal: NodeJS.Signals, quiet: readonly string[] = ["ESRCH"]) => {
          for (const group of foreignGroups) sendToGroup(group, signal, quiet);
        };
        let hardKill: NodeJS.Timeout | undefined;
        const scheduleHardKill = (why: string) => {
          if (hardKill) return;
          hardKill = setTimeout(() => {
            // The step may have started a browser during the grace.
            findForeignGroups();
            stepNote(`${why}: SIGKILL to its process group${foreignGroups.size > 0 ? ` and the ${foreignGroups.size} it started` : ""}`);
            killGroup("SIGKILL");
            killForeignGroups("SIGKILL");
          }, killGraceMs);
        };
        const limit = setTimeout(() => {
          timedOut = true;
          findForeignGroups();
          stepNote(
            `step timed out after ${formatTimeout(command.timeoutMs)}: SIGTERM to its process group${foreignGroups.size > 0 ? ` and the ${foreignGroups.size} it started` : ""}`
          );
          killGroup("SIGTERM");
          killForeignGroups("SIGTERM");
          scheduleHardKill("step still alive after SIGTERM");
        }, command.timeoutMs);
        // The step's own process ended: whatever it left (a browser, a grandchild) would hold the
        // output pipes open and keep `close` from firing until the limit, recording a finished step
        // as timed out. Nothing a step starts is meant to outlive it, so the rest of its group and
        // the groups its processes started are ended too (found while a member of its group, the
        // node the shell started, is still alive).
        child.on("exit", () => {
          findForeignGroups();
          killGroup("SIGTERM");
          killForeignGroups("SIGTERM");
          scheduleHardKill("step's leftover processes still alive after SIGTERM");
        });
        // One unfinished line per stream: an address cut at a chunk boundary would escape redaction.
        const logLines = (stream: NodeJS.ReadableStream) => {
          let pending: Buffer = Buffer.alloc(0);
          stream.on("data", (buf: Buffer) => {
            const all = Buffer.concat([pending, buf]);
            const end = all.lastIndexOf(0x0a) + 1;
            pending = all.subarray(end);
            if (end > 0) write(redactUrlsIn(all.subarray(0, end).toString("utf8")));
          });
          stream.on("end", () => {
            if (pending.length > 0) write(`${redactUrlsIn(pending.toString("utf8"))}\n`);
          });
        };
        for (const stream of [child.stdout, child.stderr]) {
          if (opts.concurrent) stream.on("data", (buf: Buffer) => output.push(buf));
          else logLines(stream);
        }
        child.on("error", (err) => {
          clearTimeout(limit);
          clearTimeout(hardKill);
          stepNote(`could not start: ${err.message}`);
          resolve(127);
        });
        // `close` waits for the output pipes, which a surviving grandchild holds open: the kills
        // above reach it. Whatever is still in those groups then (a member that ignored SIGTERM with
        // its output detached) is killed outright. EPERM here is a group already gone: macOS answers
        // it for a group whose last members have exited but are not reaped yet.
        child.on("close", (exitCode, signal) => {
          clearTimeout(limit);
          clearTimeout(hardKill);
          killGroup("SIGKILL", ["ESRCH", "EPERM"]);
          killForeignGroups("SIGKILL", ["ESRCH", "EPERM"]);
          resolve(timedOut ? STEP_TIMEOUT_EXIT_CODE : (exitCode ?? (signal ? 128 : 1)));
        });
      });
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      const ok = code === 0 && !timedOut;
      const outcomeLine = `${logStamp()} ${timedOut ? `*** TIMED OUT: ${label}` : ok ? `--- ok: ${label}` : `*** FAILED (${code}): ${label}`}\n`;
      if (opts.concurrent) {
        // One write: the block of a step never interleaves with another's.
        const body = redactUrlsIn(Buffer.concat(output).toString("utf8"));
        write(`${logStamp()} === ${label} (output)\n${body}${body === "" || body.endsWith("\n") ? "" : "\n"}${outcomeLine}`);
      } else {
        write(outcomeLine);
      }
      const reported = readStepResult(resultFile);
      const exitProblem = timedOut ? undefined : command.exitProblems?.[code];
      const result: StepResult = {
        ...reported,
        ...(!timedOut && code === command.latchedExitCode ? { login_latched: true } : {}),
        ...(exitProblem !== undefined ? { problems: [exitProblem, ...(reported.problems ?? [])] } : {}),
      };
      if (exitProblem !== undefined) stepNote(exitProblem);
      const record = runStepRecord(label, ok, seconds, result, timedOut ? command.timeoutMs : null, command.failure === "log", command.exitClasses?.[code] ?? null);
      steps.push(record);
      fs.rmSync(resultFile, { force: true });
      return { ok, code, timedOut, result, record };
    },
  };
}
