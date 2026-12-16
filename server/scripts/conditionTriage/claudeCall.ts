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
 *
 * `request.json` in the folder names the call (absent: `answer`):
 * - `answer`: the investigation's call, read-only tools;
 * - `code` (§4.5): the preparing call on branch `triage/<finding id>`, cut from `commit` in this
 *   checkout, with Edit and Write allowed inside it (never under server/migrations, scripts,
 *   .githooks or .git); the change is committed with the answer's message, and `diff.txt` /
 *   `numstat.txt` are left in the folder;
 * - `gate`: `scripts/gate.sh` on the branch, its log in `gate.log`;
 * - `drop`: the branch deleted (a refused fix).
 * Each leaves the checkout detached at `commit` again. The checkout is this one; a test names
 * another with `CONDITION_TRIAGE_CLONE` (sudo keeps no such variable, so production is the clone).
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "..", "..");
const repoRoot = path.resolve(serverDir, "..");

/** The CLI's arguments for one call (§1.4); a `code` call may edit `editRoot` (§4.5). */
export function claudeArgs(call: { prompt: string; schema: string; model: string; mcpConfig: string; settings: string; editRoot?: string }): string[] {
  const edits = call.editRoot == null ? [] : [`Edit(/${call.editRoot}/**)`, `Write(/${call.editRoot}/**)`];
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
    call.editRoot == null ? "Read,Grep,Glob,mcp__triage__*" : "Read,Grep,Glob,Edit,Write,mcp__triage__*",
    // dontAsk refuses every tool not allowed beforehand; the MCP tools (and a code call's edits) need the allowance.
    "--allowedTools",
    ["mcp__triage__sql", "mcp__triage__schema", ...edits].join(","),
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

/** Paths a code call never edits (§4.5: no migration, script or hook; never the repository's own data). */
const NO_EDIT = ["server/migrations", "scripts", ".githooks", ".git", ".claude"];

/** The deny rules: the read tools (a Read rule also governs Grep and Glob), and a code call's edits outside its paths. */
export function denySettings(paths: string[], editRoot?: string): { permissions: { deny: string[] } } {
  const rules = new Set<string>(["Read(**/.env)", "Read(**/.env.*)", "Read(**/cfraser/**)", "Read(**/PARSERS.md)"]);
  for (const p of paths) {
    if (!path.isAbsolute(p)) throw new Error(`claudeCall: deny path ${p} is not absolute`);
    rules.add(`Read(/${p}/**)`);
  }
  if (editRoot != null) {
    for (const d of NO_EDIT) {
      rules.add(`Edit(/${path.join(editRoot, d)}/**)`);
      rules.add(`Write(/${path.join(editRoot, d)}/**)`);
    }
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

/** What a call folder asks for. */
export const callRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("answer") }).strict(),
  z.object({ mode: z.literal("code"), branch: z.string().regex(/^triage\/\d+$/), commit: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z.object({ mode: z.literal("gate"), branch: z.string().regex(/^triage\/\d+$/), commit: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z.object({ mode: z.literal("drop"), branch: z.string().regex(/^triage\/\d+$/), commit: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
]);
export type CallRequest = z.infer<typeof callRequestSchema>;

/** Each mode's time limit (§1.4: ten minutes for the investigation; the gate runs every suite). */
export const CALL_LIMITS_MS: Record<CallRequest["mode"], number> = { answer: 10 * 60_000, code: 20 * 60_000, gate: 60 * 60_000, drop: 60_000 };

/** Exit codes the worker reads: the CLI is not installed; the call hit its time limit. */
export const CLI_MISSING_EXIT = 127;
export const CALL_TIMEOUT_EXIT = 124;

/** The call's time limit: the mode's; CONDITION_TRIAGE_CALL_TIMEOUT_MS shortens it in tests. */
function callTimeoutMs(raw: string | undefined, mode: CallRequest["mode"]): number {
  if (raw == null || raw === "") return CALL_LIMITS_MS[mode];
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`CONDITION_TRIAGE_CALL_TIMEOUT_MS: ${raw} is not a positive whole number of milliseconds`);
  return n;
}

/**
 * Runs `command` in its own process group with its output in two files, stopped at `limitMs`
 * (SIGTERM to the group, SIGKILL ten seconds later). Its exit code; 127 when it cannot start,
 * 124 when the limit stopped it.
 */
async function runLimited(command: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; out: string; err: string; limitMs: number }): Promise<number> {
  const out = fs.openSync(o.out, "w");
  const err = fs.openSync(o.err, "w");
  // Its own process group, so the limit stops the CLI and the MCP server it started. The limit is
  // enforced here, by the user the CLI runs as: the worker cannot signal the triage user's processes.
  const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", out, err], detached: true });
  const signalGroup = (signal: NodeJS.Signals) => {
    if (child.pid == null) return;
    try {
      process.kill(-child.pid, signal);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  };
  const onTerm = () => signalGroup("SIGTERM");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onTerm);
  let timedOut = false;
  const limit = setTimeout(() => {
    timedOut = true;
    signalGroup("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), 10_000).unref();
  }, o.limitMs);
  const code = await new Promise<number>((resolve) => {
    // A command that cannot start (not installed) is exit 127, as a shell says it.
    child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? CLI_MISSING_EXIT : 1));
    child.on("exit", (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  });
  clearTimeout(limit);
  process.off("SIGTERM", onTerm);
  process.off("SIGINT", onTerm);
  fs.closeSync(out);
  fs.closeSync(err);
  return timedOut ? CALL_TIMEOUT_EXIT : code;
}

/** git in the checkout, as the triage (never the owner's identity). */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=nw-tracker triage", "-c", "user.email=triage@localhost", ...args], { cwd, encoding: "utf8" });
}

/** A one-line answer for the modes without a CLI, in the CLI's own result shape. */
function writeResult(dir: string, structured: unknown): void {
  fs.writeFileSync(path.join(dir, "answer.json"), JSON.stringify({ type: "result", is_error: false, structured_output: structured }));
}

const codeAnswerMessageSchema = z.object({ structured_output: z.object({ commit_message: z.string().min(1) }).passthrough() }).passthrough();

async function main(): Promise<void> {
  const dir = process.argv[2];
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) throw new Error("usage: claudeCall.ts <absolute call folder>");
  const requestFile = path.join(dir, "request.json");
  const request: CallRequest = fs.existsSync(requestFile)
    ? parseJsonWith(callRequestSchema, fs.readFileSync(requestFile, "utf8"), "request.json")
    : { mode: "answer" };
  const checkout = process.env.CONDITION_TRIAGE_CLONE || repoRoot;
  const limitMs = callTimeoutMs(process.env.CONDITION_TRIAGE_CALL_TIMEOUT_MS, request.mode);

  // The branch modes move and reset this checkout: never one with work of its own in it.
  if (request.mode !== "answer" && git(checkout, ["status", "--porcelain"]).trim() !== "") {
    throw new Error(`claudeCall: ${checkout} has uncommitted changes; a ${request.mode} call runs only in a clean clone`);
  }
  if (request.mode === "drop") {
    git(checkout, ["checkout", "--quiet", "--detach", request.commit]);
    git(checkout, ["branch", "-D", "--quiet", request.branch]);
    writeResult(dir, { dropped: request.branch });
    return;
  }
  if (request.mode === "gate") {
    git(checkout, ["checkout", "--quiet", request.branch]);
    try {
      const gate = process.env.CONDITION_TRIAGE_GATE || path.join(checkout, "scripts", "gate.sh");
      const code = await runLimited(gate, [], { cwd: checkout, env: process.env, out: path.join(dir, "gate.log"), err: path.join(dir, "gate.err.log"), limitMs });
      writeResult(dir, { gate_exit: code });
      process.exitCode = code === CALL_TIMEOUT_EXIT || code === CLI_MISSING_EXIT ? code : 0;
    } finally {
      git(checkout, ["checkout", "--quiet", "--detach", request.commit]);
    }
    return;
  }

  const deny = parseJsonWith(z.array(z.string()), fs.readFileSync(path.join(dir, "deny.json"), "utf8"), "deny.json");
  const mcpConfig = path.join(dir, "mcp.json");
  const settings = path.join(dir, "settings.json");
  const editRoot = request.mode === "code" ? fs.realpathSync(checkout) : undefined;
  fs.writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: { triage: { type: "stdio", command: tsxBinary(), args: [path.join(here, "sqlMcp.ts")], env: { TRIAGE_REPRO_DIR: dir } } },
    })
  );
  fs.writeFileSync(settings, JSON.stringify(denySettings(deny, editRoot)));
  const args = claudeArgs({
    prompt: fs.readFileSync(path.join(dir, "prompt.md"), "utf8"),
    schema: fs.readFileSync(path.join(dir, "schema.json"), "utf8"),
    model: process.env.CONDITION_TRIAGE_MODEL || "opus",
    mcpConfig,
    settings,
    editRoot,
  });
  if (request.mode === "code") git(checkout, ["checkout", "--quiet", "-B", request.branch, request.commit]);
  try {
    const code = await runLimited(process.env.CONDITION_TRIAGE_CLAUDE_BIN || "claude", args, {
      cwd: checkout,
      env: cliEnvironment(process.env),
      out: path.join(dir, "answer.json"),
      err: path.join(dir, "stderr.txt"),
      limitMs,
    });
    process.exitCode = code;
    if (request.mode === "code" && code === 0) {
      // The change is committed with the answer's message; the worker reads the diff from the folder.
      const answer = parseJsonWith(codeAnswerMessageSchema, fs.readFileSync(path.join(dir, "answer.json"), "utf8"), "the CLI's answer");
      git(checkout, ["add", "--all"]);
      if (git(checkout, ["status", "--porcelain"]).trim() !== "") {
        git(checkout, ["commit", "--quiet", "--no-verify", "-m", answer.structured_output.commit_message]);
      }
      fs.writeFileSync(path.join(dir, "diff.txt"), git(checkout, ["diff", request.commit, request.branch]));
      fs.writeFileSync(path.join(dir, "numstat.txt"), git(checkout, ["diff", "--numstat", request.commit, request.branch]));
      fs.writeFileSync(path.join(dir, "message.txt"), git(checkout, ["log", "--format=%B", `${request.commit}..${request.branch}`]));
    }
  } finally {
    if (request.mode === "code") {
      // Whatever the call left uncommitted is not kept.
      git(checkout, ["reset", "--quiet", "--hard"]);
      git(checkout, ["clean", "--quiet", "-fd"]);
      git(checkout, ["checkout", "--quiet", "--detach", request.commit]);
    }
  }
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
