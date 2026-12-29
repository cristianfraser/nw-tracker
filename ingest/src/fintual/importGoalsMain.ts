/**
 * Read the person's Fintual goals, each with its dated balance, and send them (`broker.goals`): what the
 * APV and Reserva accounts are worth, and their funds' valor cuota of the day. The server decides what the
 * read is for (it applies one from 18:00 Chile of a publish day, or one that an evening before still waits
 * for) and asks for it on that schedule; every full sources poll makes one more.
 *
 *   npm run import:fintual-goals -w nw-tracker-ingest              # report only
 *   npm run import:fintual-goals -w nw-tracker-ingest -- --apply   # write
 *   … -- --stored                                                  # the newest reading kept, no site asked
 *
 * With Fintual switched on and nobody signed in the step fails as one that needs the person: the server
 * turns that into its notice that Fintual needs a sign-in (`fintualGoalsRead.ts`), as it does for a
 * session that ended and could not be replaced.
 */
import { brokerGoalsKind, type BrokerGoalsApplyDetails } from "nw-tracker-contracts";
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";
import { ClassifiedStepError, noteStepFailure, stepFailureClassOf } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { goalsEnvelope, pruneFintualReadings, readGoals } from "./readings.js";

const apply = process.argv.includes("--apply");
const stored = process.argv.includes("--stored");

const OUTCOME: Record<BrokerGoalsApplyDetails["outcome"], string> = {
  written: "the app's figures moved",
  unchanged: "what the app holds already",
  older_closure: "an older closure day than the one applied: only that day's valores cuota were judged",
  not_due: "no publish day is waited for at this hour: nothing written",
  older_reading: "a later reading was applied already: nothing written",
};

function left(why: string): number {
  console.log(`Fintual goals: skipped — ${why}`);
  reportStepResult({ nothing_to_do: why });
  return 0;
}

function failed(what: string, err: unknown, line: string): number {
  console.log(`${what} — ${line}`);
  reportStepResult({ problems: [`${what} — ${line}`.slice(0, 500)] });
  noteStepFailure(err);
  return 1;
}

async function main(): Promise<number> {
  const off = stored ? null : sourceSwitchedOff("fintual");
  if (off !== null) return left(off);
  let read;
  try {
    read = await readGoals({ stored });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const signIn = err instanceof FintualSignInNeededError && stepFailureClassOf(err) === null;
    return failed("Fintual goals NOT read", signIn ? new ClassifiedStepError({ class: "needs_owner", kind: "not_set_up" }, message, { cause: err }) : err, message);
  }
  if (read === null) return left("no reading is kept");
  let details: BrokerGoalsApplyDetails;
  try {
    const { payload, source } = goalsEnvelope(read);
    const result = await ingestClient().send(brokerGoalsKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerGoalsApplyDetails;
  } catch (err) {
    return failed("Fintual goals NOT taken by the server", err, describeIngestFailure(err));
  }
  if (apply && !stored) pruneFintualReadings("goals");
  const what = OUTCOME[details.outcome];
  console.log(`Fintual goals: ${details.goals} listed, ${details.tracked} tracked${details.publish_ymd === null ? "" : `, published for ${details.publish_ymd}`} — ${what}`);
  for (const note of details.notes) console.log(`  ${note}`);
  if (!apply) console.log("Report only — nothing written.");
  reportStepResult(details.outcome === "written" ? { inserted: details.changes } : { nothing_to_do: what });
  return 0;
}

process.exitCode = await main();
