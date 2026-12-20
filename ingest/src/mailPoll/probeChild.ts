/**
 * Run the mail probe (`probeMain.ts`) as a child process and read its answer. The probe talks to
 * Gmail; its failures (a socket error, a hang) must stay in the child, never reach the service.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { mailDueAnswerSchema, type MailDueAnswer } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveRepoRoot } from "../paths.js";
import { readIngestScripts, stepCommandLine } from "../runner/steps.js";

export const MAIL_PROBE_TIMEOUT_MS = 75_000;
const KILL_GRACE_MS = 5_000;

export type ProbeChildOptions = {
  /** The package directory the script runs in (default: the repo's `ingest/`). */
  cwd?: string;
  /** The script's command line (default: `probe:mail` from `ingest/package.json`). */
  commandLine?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

/** The one stdout line of a probe child → the answer; anything else throws. */
export function parseProbeOutput(stdout: string): MailDueAnswer {
  const lines = stdout.split("\n").filter((l) => l.trim() !== "");
  if (lines.length !== 1) throw new Error(`mail probe printed ${lines.length} line(s) on stdout, expected one`);
  return parseJsonWith(mailDueAnswerSchema, lines[0] as string, "mail probe answer");
}

export function runMailProbeChild(opts: ProbeChildOptions = {}): Promise<MailDueAnswer> {
  const cwd = opts.cwd ?? path.join(resolveRepoRoot(), "ingest");
  const commandLine = opts.commandLine ?? stepCommandLine(readIngestScripts(cwd), { script: "probe:mail", args: [] });
  const baseEnv = opts.env ?? process.env;
  const binDirs = [path.join(cwd, "node_modules", ".bin"), path.join(cwd, "..", "node_modules", ".bin")];
  const PATH = [...binDirs, ...(baseEnv.PATH ? [baseEnv.PATH] : [])].join(path.delimiter);
  const timeoutMs = opts.timeoutMs ?? MAIL_PROBE_TIMEOUT_MS;
  return new Promise<MailDueAnswer>((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", commandLine], { cwd, env: { ...baseEnv, PATH }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid != null) process.kill(-child.pid, signal);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
    };
    const limit = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
    }, timeoutMs);
    const hardKill = setTimeout(() => killGroup("SIGKILL"), timeoutMs + KILL_GRACE_MS);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => {
      clearTimeout(limit);
      clearTimeout(hardKill);
      reject(new Error(`mail probe could not start: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(limit);
      clearTimeout(hardKill);
      try {
        killGroup("SIGKILL");
      } catch {
        // a group already gone
      }
      const tail = Buffer.concat(err).toString("utf8").trim().split("\n").slice(-3).join(" | ");
      if (timedOut) return reject(new Error(`mail probe timed out after ${timeoutMs / 1000} s${tail ? `: ${tail}` : ""}`));
      if (code !== 0) return reject(new Error(`mail probe exited ${code ?? signal}${tail ? `: ${tail}` : ""}`));
      try {
        resolve(parseProbeOutput(Buffer.concat(out).toString("utf8")));
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  });
}
