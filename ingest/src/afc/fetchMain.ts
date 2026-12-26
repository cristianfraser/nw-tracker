/**
 * AFC (Fondo de Cesantía) through ClaveÚnica:
 *
 *   npm run fetch:afc -- [--apply] [--background] [--clave-unica] [--expect=YYYY-MM] [--overdue]   # the nightly read (fetch.ts)
 *   npm run fetch:afc -- --stored [--apply]                       # what earlier reads kept, no sign-in
 *   npm run fetch:afc -- --capture [--clave-unica] [--code-from-stdin] [--minutes=N] [--force]   # a supervised capture
 *
 * The sign-in is the one `cfraser/afc-fetch.json` names (`"login"`: the AFC's own clave when absent,
 * or `"clave_unica"`, which mails a code); `--clave-unica` takes the ClaveÚnica path whatever it says.
 */
import { runAfcCapture } from "./capture.js";
import { runAfcFetch, sendStoredAfc } from "./fetch.js";
import { afcLoginMethod } from "../config.js";
import { minIntervalArg } from "../runGuard.js";
import { log } from "../log.js";
import { noteStepFailure } from "../stepFailure.js";

const FORCED_EXIT_GRACE_MS = 10_000;

// A run killed mid-wait (the mailbox poll, the capture loop) must end: Playwright's own SIGTERM
// handler closes the browser but left the process alive on 2026-10-17.
process.on("SIGTERM", () => process.exit(143));

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--stored")) return sendStoredAfc(argv.includes("--apply"));
  const minIntervalMinutes = minIntervalArg(argv);
  const force = argv.includes("--force");
  const background = argv.includes("--background");
  const login = argv.includes("--clave-unica") ? "clave_unica" : afcLoginMethod();
  if (!argv.includes("--capture")) {
    const expectedPeriod = argv.find((a) => a.startsWith("--expect="))?.split("=")[1] ?? null;
    if (expectedPeriod != null && !/^\d{4}-\d{2}$/.test(expectedPeriod)) throw new Error(`--expect takes YYYY-MM, got «${expectedPeriod}»`);
    return runAfcFetch({ apply: argv.includes("--apply"), background, force, minIntervalMinutes, login, expectedPeriod, overdue: argv.includes("--overdue") });
  }
  const minutesRaw = Number(argv.find((a) => a.startsWith("--minutes="))?.split("=")[1]);
  return runAfcCapture(
    { capture: true, background, movementsOnly: false, balancePoll: false, minIntervalMinutes, force, only: [] },
    { claveUnica: login === "clave_unica", codeFromStdin: argv.includes("--code-from-stdin"), captureMinutes: Number.isFinite(minutesRaw) && minutesRaw > 0 ? minutesRaw : undefined }
  );
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    // What the failure is (a timeout, the run guard), for the run report's step (`stepFailure.ts`).
    noteStepFailure(err);
    process.exitCode = 1;
  })
  .finally(() => {
    const timer = setTimeout(() => {
      log(`process still alive ${FORCED_EXIT_GRACE_MS / 1000} s after the run — forcing exit`);
      process.exit(process.exitCode ?? 1);
    }, FORCED_EXIT_GRACE_MS);
    timer.unref();
  });
