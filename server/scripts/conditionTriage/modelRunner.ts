/**
 * The worker's side of a model call (docs/condition-triage-plan.md §1.4, §1.7): starts `claudeCall.ts`
 * over a call folder — through the triage user's wrapper (`sudo -n -u <user> <wrapper> <folder>`)
 * when one is configured, else in this checkout — in its own process group with an explicit
 * environment (the token, never an API key) and reads the CLI's JSON. The call stops itself at the
 * time limit (claudeCall.ts); the worker stops waiting a grace later. A usage limit, a sign-in
 * refusal, a timeout or an answer without structured output is a failure (no answer), never a
 * verdict; no token or no CLI is fatal (the job fails, §1.6).
 */
import { tsxBinary } from "../../src/tsxBinary.js";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { keychainSecretFromSecurityOutput, securityFailureNote } from "nw-tracker-contracts/formats/keychainSecret";
import { CALL_TIMEOUT_EXIT, CLI_MISSING_EXIT } from "./claudeCall.js";
import type { ModelAnswer, ModelRunner } from "./worker.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "..", "..");

export type CliRunnerOptions = {
  /** The token handed to the CLI as CLAUDE_CODE_OAUTH_TOKEN (read at each call). */
  token: () => string;
  model: string;
  /** The CLI binary claudeCall runs (default `claude`). */
  claudeBin: string | null;
  /**
   * The triage user, its wrapper and the commit its clone is moved to (production); null runs the
   * CLI as this user (development, tests).
   */
  sudo: { user: string; wrapper: string; commit: string } | null;
  timeoutMs: number;
  /** More environment for the call (a test's stub reads its canned answer from it). */
  extraEnv?: Record<string, string>;
};

/** The CLI's `--output-format json` result, as far as the worker reads it. */
const cliResultSchema = z
  .object({ is_error: z.boolean().optional(), subtype: z.string().optional(), result: z.string().optional(), structured_output: z.unknown().optional() })
  .passthrough();

/** The keychain item `nw-tracker-claude` (the token `claude setup-token` printed). */
export function keychainToken(): string {
  // `-g`, never `-w`: see the contracts' `keychainSecret.ts`.
  const r = spawnSync("security", ["find-generic-password", "-s", "nw-tracker-claude", "-g"], { encoding: "utf8" });
  if (r.error) throw new Error(`condition triage: the security command could not run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`condition triage: the keychain item nw-tracker-claude could not be read: ${securityFailureNote(r.stderr)}`);
  const out = keychainSecretFromSecurityOutput(r.stderr).trim();
  if (out === "") throw new Error("condition triage: the keychain item nw-tracker-claude is empty");
  return out;
}

/** Reads the CLI's answer file into a model answer. Pure over the text. */
export function readCliAnswer(text: string, exitCode: number): ModelAnswer {
  if (text.trim() === "") return { failure: `the CLI wrote nothing (exit ${exitCode})` };
  const out = parseJsonWith(cliResultSchema, text, "CLI answer");
  if (out.is_error === true) return { failure: `the CLI reported an error (${out.subtype ?? "error"}): ${(out.result ?? "").slice(0, 300)}` };
  if (out.structured_output === undefined) return { failure: `the CLI answered without structured output (${out.subtype ?? "no subtype"})` };
  return { structured: out.structured_output };
}

export function cliModelRunner(opts: CliRunnerOptions): ModelRunner {
  return async (callDir: string, limitMs?: number): Promise<ModelAnswer> => {
    const limit = limitMs ?? opts.timeoutMs;
    let token: string;
    try {
      token = opts.token();
    } catch (err) {
      return { fatal: `no sign-in token: ${(err as Error).message}` };
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/",
      CLAUDE_CODE_OAUTH_TOKEN: token,
      CONDITION_TRIAGE_MODEL: opts.model,
      // Read by claudeCall only without sudo (which keeps no such variable): production uses each mode's own limit.
      CONDITION_TRIAGE_CALL_TIMEOUT_MS: String(limit),
      ...(opts.claudeBin == null ? {} : { CONDITION_TRIAGE_CLAUDE_BIN: opts.claudeBin }),
      ...opts.extraEnv,
    };
    const [command, args] =
      opts.sudo == null
        ? [tsxBinary(), [path.join(here, "claudeCall.ts"), callDir]]
        : ["/usr/bin/sudo", ["-n", "-u", opts.sudo.user, opts.sudo.wrapper, callDir, opts.sudo.commit]];
    const child = spawn(command, args, { cwd: serverDir, env, detached: true, stdio: ["ignore", "inherit", "inherit"] });
    // claudeCall enforces the limit itself (under sudo only it can signal the CLI). This is the backstop:
    // past the limit and a grace, the worker signals what it may and stops waiting.
    let abandoned = false;
    const code = await new Promise<number | "spawn_failed">((resolve) => {
      const backstop = setTimeout(() => {
        abandoned = true;
        if (child.pid != null) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (e) {
            const errno = (e as NodeJS.ErrnoException).code;
            if (errno !== "ESRCH") console.error(`[condition-triage] could not stop the call (${errno ?? "?"}); no longer waiting for it`);
          }
        }
        resolve(1);
      }, limit + BACKSTOP_GRACE_MS);
      child.on("error", () => {
        clearTimeout(backstop);
        resolve("spawn_failed");
      });
      child.on("exit", (c) => {
        clearTimeout(backstop);
        resolve(c ?? 1);
      });
    });
    if (code === "spawn_failed") return { fatal: `could not start ${command}` };
    if (abandoned || code === CALL_TIMEOUT_EXIT) return { failure: `the call timed out after ${Math.max(1, Math.round(limit / 60_000))} min` };
    if (code === CLI_MISSING_EXIT) return { fatal: "the Claude CLI is not installed where the call looks for it" };
    const answer = path.join(callDir, "answer.json");
    if (!fs.existsSync(answer)) return { failure: `the call wrote no answer (exit ${code})` };
    return readCliAnswer(fs.readFileSync(answer, "utf8"), code);
  };
}

/** How long past its own limit the worker waits for a call before giving up on it. */
const BACKSTOP_GRACE_MS = 30_000;
