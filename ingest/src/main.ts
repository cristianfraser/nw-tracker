import { runSantander } from "./santander/run.js";
import { runRacional } from "./racional/run.js";
import { runAfpUnoCapture } from "./afpUno/capture.js";
import { runAfcCapture } from "./afc/capture.js";
import type { BankName } from "./config.js";
import type { RunOptions } from "./runTypes.js";
import fs from "node:fs";
import { minIntervalArg } from "./runGuard.js";
import { log } from "./log.js";
import { reportStepResult } from "./stepResult.js";
import { noteStepFailure } from "./stepFailure.js";

/**
 * How long the process may linger after the run is over before it is exited by force.
 *
 * Playwright keeps the event loop alive for as long as a browser is connected, so a context that
 * escaped its close — a login that threw before the session's try/finally (2026-09-11) — turns a
 * reported failure into a process that never exits. In the unattended pipeline that is worse than any
 * failure: the run waits on the step forever and every later run queues behind it. A
 * clean run exits on its own the moment the loop is empty (the timer is unref'd); only a leak reaches
 * the forced exit, and it is logged so the leak stays visible.
 */
const FORCED_EXIT_GRACE_MS = 10_000;

// A run the runner kills at its time limit must end at once: Playwright's own SIGTERM handler only
// starts closing the browser and leaves the process alive, so a hung Chrome kept the step running
// until the SIGKILL, which skips the exit handler that kills Chrome's own process group.
process.on("SIGTERM", () => process.exit(143));

const USAGE = `Usage: npm run fetch -w nw-tracker-ingest -- <santander|racional|afp-uno|afc> [options]

Options:
  --capture          Save every API request/response + screenshots; keep downloads out of the inbox.
                     Use this for the first (supervised) run of a bank.
  --background       Park the Chrome window off-screen — the run is invisible but not headless.
                     Use this for scheduled runs; true headless is blocked by Santander.
  --movements-only   Skip statement and cartola downloads.
  --balance-poll     Santander: send the login's balances to the server and read only the
                     movements of the products that disagree with the app (the hourly poll).
  --only=a,b         Run only these steps, so a re-test costs no extra requests.
                     santander: card-movements, checking-movements, checking-usd-movements,
                                card-statements, checking-cartolas, checking-usd-cartolas,
                                term-deposits, tax-certificates
                     racional:  movements, positions
                     afp-uno:   capture (supervised: --capture, no --background);
                                the nightly read is npm run fetch:afp-uno -w nw-tracker-ingest
                     afc:       capture (supervised, signs in through ClaveÚnica + its e-mail code)
  --min-interval=N   Minimum minutes since the last run of this bank (default 30).
  --force            Run despite the interval, and re-fetch documents already recorded.
`;

const RUNNERS: Partial<Record<BankName, (opts: RunOptions) => Promise<number>>> = {
  santander: runSantander,
  racional: runRacional,
  "afp-uno": runAfpUnoCapture,
  afc: runAfcCapture,
};

/** Read `--flag=a,b` into a trimmed list; empty when the flag is absent. */
function listFlag(argv: string[], name: string): string[] {
  const raw = argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? "";
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  const bank = (argv.find((a) => !a.startsWith("-")) ?? "") as BankName;
  const runner = RUNNERS[bank];
  if (!runner) {
    throw new Error(`Unknown bank "${bank}". Expected one of: ${Object.keys(RUNNERS).join(", ")}.`);
  }

  process.exitCode = await runner({
    capture: argv.includes("--capture"),
    background: argv.includes("--background"),
    movementsOnly: argv.includes("--movements-only"),
    balancePoll: argv.includes("--balance-poll"),
    minIntervalMinutes: minIntervalArg(argv),
    force: argv.includes("--force"),
    only: listFlag(argv, "only"),
  });
}

main()
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log(`FAILED: ${message}`);
    // The step's report names why it failed (the run message and the Activity pane list it).
    reportStepResult({ problems: [message.split("\n")[0]!] });
    // What the failure is (a timeout, the run guard, a passkey prompt), from its error (`stepFailure.ts`).
    noteStepFailure(err);
    process.exitCode = 1;
  })
  .finally(() => {
    const timer = setTimeout(() => {
      const code = process.exitCode ?? 0;
      // Written synchronously: process.exit() does not wait for a pending stderr write to a pipe.
      fs.writeSync(process.stderr.fd, `run is over but something kept the process alive — exiting with code ${code}\n`);
      process.exit(code);
    }, FORCED_EXIT_GRACE_MS);
    timer.unref();
  });
