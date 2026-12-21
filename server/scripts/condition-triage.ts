/**
 * The condition triage worker's entry (docs/condition-triage-plan.md §1.3): claims one queued
 * `condition.triage` job and runs it (`scripts/conditionTriage/worker.ts`). Started by the
 * LaunchAgent `com.user.nw-tracker-triage` through `scripts/condition-triage.sh`, from the triage
 * worktree (no `cfraser/`, `.env` or `PARSERS.md`: it refuses beside them). Never opens a database
 * itself.
 *
 * Environment:
 *   CONDITION_TRIAGE_SERVER_URL      the server (default http://127.0.0.1:3001)
 *   INGEST_TOKEN                     the server's ingest token, when it sets one (the worker routes are ingest routes)
 *   NW_CONDITION_TRIAGE_DIR          the server's triage folder (default this checkout's server/data/condition-triage)
 *   CONDITION_TRIAGE_REPRO_BASE      the synthetic person (default server/data/nw-tracker.test.db)
 *   CONDITION_TRIAGE_HANDOFF_DIR     where call folders go (default <triage dir>/work/handoff)
 *   CONDITION_TRIAGE_MAIN_CHECKOUT   the owner's checkout: its live database is never opened, and it is denied to the CLI's read tools
 *   CONDITION_TRIAGE_SUDO_USER       the triage user (production nwtriage); unset runs the CLI as this user
 *   CONDITION_TRIAGE_WRAPPER         its wrapper (default /Users/<user>/bin/triage-claude; scripts/install-triage-user.sh)
 *   CONDITION_TRIAGE_CLAUDE_BIN      the CLI (default claude)
 *   CONDITION_TRIAGE_MODEL           default opus
 *   CONDITION_TRIAGE_SEND            1 sends verified reproductions to the model (default off: §5 shadow)
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvFlag } from "nw-tracker-contracts/formats/flags";
import { conditionTriageDir } from "../src/conditionTriage/triageDir.js";
import { cliModelRunner, keychainToken } from "./conditionTriage/modelRunner.js";
import { failClaimedJob, loadAnswerSchema, runTriageWorker } from "./conditionTriage/worker.js";
import { TRIAGE_WORKER_ERROR_SITE } from "nw-tracker-contracts/requests/conditionFindings";
import { INGEST_ERRORS_API_PATH, type IngestServiceError } from "nw-tracker-contracts/requests/ingestErrors";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serverDir, "..");

const env = (name: string): string | null => {
  const v = process.env[name]?.trim();
  return v ? v : null;
};

const server = { baseUrl: env("CONDITION_TRIAGE_SERVER_URL") ?? "http://127.0.0.1:3001", token: env("INGEST_TOKEN") };
/** The job this process holds, so a crash completes it as failed instead of leaving it to lapse as lost. */
let claimed: number | null = null;

async function main(): Promise<void> {
  const triageDir = env("NW_CONDITION_TRIAGE_DIR") ?? conditionTriageDir();
  const model = env("CONDITION_TRIAGE_MODEL") ?? "opus";
  const sudoUser = env("CONDITION_TRIAGE_SUDO_USER");
  const main = env("CONDITION_TRIAGE_MAIN_CHECKOUT");
  await loadAnswerSchema();
  // The deployed commit: the triage user's clone runs it, and a prepared fix's branch is cut from it.
  const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const job = await runTriageWorker({
    ...server,
    worker: `condition-triage@${process.pid}`,
    triageDir,
    repoRoot,
    liveDb: path.join(main ?? repoRoot, "server", "data", "nw-tracker.db"),
    reproBase: env("CONDITION_TRIAGE_REPRO_BASE") ?? path.join(serverDir, "data", "nw-tracker.test.db"),
    handoffDir: env("CONDITION_TRIAGE_HANDOFF_DIR") ?? path.join(triageDir, "work", "handoff"),
    denyPaths: [path.join(serverDir, "data"), ...(main == null ? [] : [main, path.join(main, "server", "data")])],
    runModel: cliModelRunner({
      token: keychainToken,
      model,
      claudeBin: env("CONDITION_TRIAGE_CLAUDE_BIN"),
      sudo:
        sudoUser == null
          ? null
          : {
              user: sudoUser,
              wrapper: env("CONDITION_TRIAGE_WRAPPER") ?? `/Users/${sudoUser}/bin/triage-claude`,
              // The triage user's clone runs the same commit as this worktree.
              commit,
            },
      timeoutMs: 10 * 60_000,
    }),
    commit,
    send: parseEnvFlag("CONDITION_TRIAGE_SEND", process.env.CONDITION_TRIAGE_SEND) ?? false,
    model,
    capMs: 30 * 60_000,
    childLimitMs: 10 * 60_000,
    heartbeatMs: 60_000,
    log: (line) => console.log(`[condition-triage] ${line}`),
    onClaimed: (jobId) => {
      claimed = jobId;
    },
  });
  if (job != null) console.log(`[condition-triage] job ${job} done`);
}

/** A crash: logged, the claimed job (if any) completed as failed when the server answers, then exit 1. */
async function crash(err: unknown, site: IngestServiceError["site"] = "process:uncaughtException"): Promise<void> {
  console.error(`[condition-triage] crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  const jobId = claimed;
  claimed = null;
  if (jobId != null) {
    await failClaimedJob(server, jobId, err).catch((e: unknown) => console.error(`[condition-triage] job ${jobId} not completed: ${String(e)}`));
  }
  await reportCrash(site, err).catch((e: unknown) => console.error(`[condition-triage] crash not reported: ${String(e)}`));
  process.exit(1);
}

/** The error's class as the errors route takes it (no import of the server's recorder: it opens the database). */
function crashErrorClass(err: unknown): string {
  if (!(err instanceof Error)) return "NonError";
  const name = (err.constructor?.name || err.name || "Error").replace(/[^\w$]/g, "_");
  return /^[A-Za-z_$]/.test(name) ? name : `E${name}`;
}

/** Sends the crash to `POST /api/ingest/errors` as the triage worker's own error (never triaged), once, within 5 s. */
async function reportCrash(site: IngestServiceError["site"], err: unknown): Promise<void> {
  const body: IngestServiceError = {
    source: TRIAGE_WORKER_ERROR_SITE,
    site,
    error_class: crashErrorClass(err),
    message: (err instanceof Error ? err.message : String(err)).slice(0, 4000),
    ...(err instanceof Error && err.stack != null ? { stack: err.stack.slice(0, 8000) } : {}),
  };
  const res = await fetch(`${server.baseUrl}${INGEST_ERRORS_API_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(server.token ? { authorization: `Bearer ${server.token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`${INGEST_ERRORS_API_PATH} answered ${res.status}`);
}

process.on("uncaughtException", (err) => void crash(err, "process:uncaughtException"));
process.on("unhandledRejection", (err) => void crash(err, "process:unhandledRejection"));
await main().catch(crash);
