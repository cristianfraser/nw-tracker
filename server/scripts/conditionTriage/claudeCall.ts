/**
 * One model call (docs/condition-triage-plan.md §1.4, §1.7): the Claude CLI in print mode over one
 * call folder, run in the checkout it lives in (the triage user's clone in production, through
 * `sudo -u nwtriage /Users/nwtriage/bin/triage-claude <folder>`; the worker's own checkout in a
 * test). The folder holds `prompt.md`, `schema.json`, `deny.json` (absolute paths the CLI's read
 * tools are denied) and the reproduction `repro-<n>.db`; this writes `mcp.json` and
 * `settings.json` there, runs the CLI, and leaves its JSON on stdout in `answer.json`.
 *
 *   CLAUDE_CODE_OAUTH_TOKEN=… tsx scripts/conditionTriage/claudeCall.ts <call folder>
 *
 * The token is the sign-in: `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` are removed from the CLI's
 * environment (in print mode a key would win and bill an API account), and `--bare` is never passed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "..", "..");
const repoRoot = path.resolve(serverDir, "..");

/** The CLI's arguments for one call (§1.4). */
export function claudeArgs(call: { prompt: string; schema: string; model: string; mcpConfig: string; settings: string }): string[] {
  return [
    "-p",
    call.prompt,
    "--model",
    call.model,
    "--output-format",
    "json",
    "--json-schema",
    call.schema,
    "--max-turns",
    "30",
    "--tools",
    "Read,Grep,Glob,mcp__triage__*",
    // dontAsk refuses every tool not allowed beforehand; the MCP tools need the allowance.
    "--allowedTools",
    "mcp__triage__sql,mcp__triage__schema",
    "--permission-mode",
    "dontAsk",
    "--mcp-config",
    call.mcpConfig,
    "--strict-mcp-config",
    "--setting-sources",
    "project",
    "--settings",
    call.settings,
  ];
}

/** The deny rules of the CLI's read tools (a Read rule also governs Grep and Glob). */
export function denySettings(paths: string[]): { permissions: { deny: string[] } } {
  const rules = new Set<string>(["Read(**/.env)", "Read(**/.env.*)", "Read(**/cfraser/**)", "Read(**/PARSERS.md)"]);
  for (const p of paths) {
    if (!path.isAbsolute(p)) throw new Error(`claudeCall: deny path ${p} is not absolute`);
    rules.add(`Read(/${p}/**)`);
  }
  return { permissions: { deny: [...rules] } };
}

/** The CLI's environment: the caller's, less any API key, with the token required. */
export function cliEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...rest } = env;
  if (!rest.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("claudeCall: CLAUDE_CODE_OAUTH_TOKEN is not set");
  return rest;
}

function tsxBinary(): string {
  const candidates = [path.join(repoRoot, "node_modules", ".bin", "tsx"), path.join(serverDir, "node_modules", ".bin", "tsx")];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`claudeCall: tsx not found (looked in ${candidates.join(", ")})`);
  return found;
}

async function main(): Promise<void> {
  const dir = process.argv[2];
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) throw new Error("usage: claudeCall.ts <absolute call folder>");
  const deny = parseJsonWith(z.array(z.string()), fs.readFileSync(path.join(dir, "deny.json"), "utf8"), "deny.json");
  const mcpConfig = path.join(dir, "mcp.json");
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: { triage: { type: "stdio", command: tsxBinary(), args: [path.join(here, "sqlMcp.ts")], env: { TRIAGE_REPRO_DIR: dir } } },
    })
  );
  fs.writeFileSync(settings, JSON.stringify(denySettings(deny)));
  const args = claudeArgs({
    prompt: fs.readFileSync(path.join(dir, "prompt.md"), "utf8"),
    schema: fs.readFileSync(path.join(dir, "schema.json"), "utf8"),
    model: process.env.CONDITION_TRIAGE_MODEL || "opus",
    mcpConfig,
    settings,
  });
  const out = fs.openSync(path.join(dir, "answer.json"), "w");
  const err = fs.openSync(path.join(dir, "stderr.txt"), "w");
  // Its own process group, so the time limit stops the CLI and the MCP server it started. The limit
  // is enforced here, by the user the CLI runs as: the worker cannot signal the triage user's processes.
  const child = spawn(process.env.CONDITION_TRIAGE_CLAUDE_BIN || "claude", args, {
    cwd: repoRoot,
    env: cliEnvironment(process.env),
    stdio: ["ignore", out, err],
    detached: true,
  });
  const signalGroup = (signal: NodeJS.Signals) => {
    if (child.pid == null) return;
    try {
      process.kill(-child.pid, signal);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  };
  process.on("SIGTERM", () => signalGroup("SIGTERM"));
  process.on("SIGINT", () => signalGroup("SIGINT"));
  let timedOut = false;
  const limit = setTimeout(() => {
    timedOut = true;
    signalGroup("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), 10_000).unref();
  }, callTimeoutMs(process.env.CONDITION_TRIAGE_CALL_TIMEOUT_MS));
  const code = await new Promise<number>((resolve) => {
    // A CLI that cannot start (not installed) is exit 127, as a shell says it.
    child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? CLI_MISSING_EXIT : 1));
    child.on("exit", (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  });
  clearTimeout(limit);
  process.exitCode = timedOut ? CALL_TIMEOUT_EXIT : code;
}

/** Exit codes the worker reads: the CLI is not installed; the call hit its time limit. */
export const CLI_MISSING_EXIT = 127;
export const CALL_TIMEOUT_EXIT = 124;

/** The call's time limit: 10 minutes (§1.4); CONDITION_TRIAGE_CALL_TIMEOUT_MS shortens it in tests. */
function callTimeoutMs(raw: string | undefined): number {
  if (raw == null || raw === "") return 10 * 60_000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`CONDITION_TRIAGE_CALL_TIMEOUT_MS: ${raw} is not a positive whole number of milliseconds`);
  return n;
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
