/**
 * Loaded before each atom script's main (`tsx --import ./src/handRun/preload.ts …` in
 * `ingest/package.json`): makes a run by hand consult the source switches and report itself
 * (`handRun.ts`), unless it is a dry run. Under the runner, or inside another hand run, the command already has its result
 * file and this does nothing — before loading anything else, so a step pays nothing for it. The
 * report is sent by `tsx`, which `npm run` has on the PATH.
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const RESULT_ENV = "NW_INGEST_STEP_RESULT";
const script = process.env.npm_lifecycle_event;

if (!process.env[RESULT_ENV] && script) {
  const { FORCE_SOURCE_FLAG, handRunAtoms, handRunIsDry, handRunSwitchedOff, newHandRunResultFile } = await import("./handRun.js");
  const args = process.argv.slice(2);
  const atoms = handRunAtoms(script, args);
  if (atoms.length > 0) {
    const startedAt = new Date();
    const forced = args.includes(FORCE_SOURCE_FLAG);
    // The flag is this module's: the command never sees it.
    process.argv = process.argv.filter((a) => a !== FORCE_SOURCE_FLAG);
    const off = forced ? null : handRunSwitchedOff(atoms);
    const resultFile = off === null ? newHandRunResultFile() : null;
    if (resultFile !== null) process.env[RESULT_ENV] = resultFile;
    const dry = handRunIsDry(args, atoms);
    // Synchronous, at exit, whichever way the command ends: the report is sent by a child.
    process.on("exit", (code) => {
      if (dry) {
        if (resultFile !== null) rmSync(dirname(resultFile), { recursive: true, force: true });
        return;
      }
      spawnSync(
        "tsx",
        [fileURLToPath(new URL("./reportMain.ts", import.meta.url)), JSON.stringify({ script, startedAt: startedAt.toISOString(), exitCode: code, dryRun: false, resultFile })],
        { stdio: "inherit" }
      );
    });
    if (off !== null) {
      console.log(`${script}: ${off} — nothing ran. To run it this once: npm run ${script} -w nw-tracker-ingest -- ${FORCE_SOURCE_FLAG}`);
      process.exit(0);
    }
  }
}
