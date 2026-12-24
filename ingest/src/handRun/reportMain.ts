/**
 * Sends a hand run's report (`preload.ts` starts it as the command exits). A server that cannot be
 * reached, or refuses, is said in one line: the command's own exit status stands.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { loadRootDotenv } from "../rootDotenv.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { handRunReport } from "./handRun.js";

const argSchema = z
  .object({ script: z.string().min(1), startedAt: z.iso.datetime(), exitCode: z.number().int(), dryRun: z.boolean(), resultFile: z.string().nullable() })
  .strict();

const run = parseJsonWith(argSchema, process.argv[2] ?? "", "hand run report argument");
loadRootDotenv();
try {
  await ingestClient().reportHandRun(handRunReport({ ...run, startedAt: new Date(run.startedAt), finishedAt: new Date() }));
} catch (err) {
  console.error(`# this run by hand was not reported to the server (its conditions stay as they were): ${describeIngestFailure(err)}`);
} finally {
  if (run.resultFile !== null) fs.rmSync(path.dirname(run.resultFile), { recursive: true, force: true });
}
