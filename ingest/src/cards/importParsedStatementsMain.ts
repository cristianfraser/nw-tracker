/**
 * Send every card statement `parse:cc-pdfs` read (`cfraser/cc-statements-parsed-all.csv`) to the
 * server as one `card.statement` of canonical statements (converted here, once). The server imports
 * the statements whose content changed since their last import.
 *
 *   npm run import:cc-statements -w nw-tracker-ingest                 # import the changed statements
 *   npm run import:cc-statements -w nw-tracker-ingest -- --dry-run    # report only
 *   npm run import:cc-statements -w nw-tracker-ingest -- --csv=<path>
 *
 * A statement that cannot be imported stops no other: the server leaves it out, and it is a keyed notice
 * (`card-statement-held`) until an import takes it. Two accounts that are, or may be, one card are another
 * (`card-account-split`).
 *
 * Exit status: non-zero when the server refuses the whole import or is not reachable; the server's
 * reasons go to the run step's problems.
 * Statements imported with lines no printed figure verified are listed in the report
 * («imported unverified»). Every statement on file that no check has verified (a printed total, the
 * feed's close, its successor's opening balance) is a keyed notice of its own, which ends when a
 * later import verifies it, or the owner accepts it as it stands in the app.
 */
import path from "node:path";
import { cardStatementKind, type CardStatementsApplyDetails } from "nw-tracker-contracts";
import { resolveCfraserDir } from "../paths.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { canonicalStatementsPayload, readParsedStatementsCsv, heldStatementNotices, splitCardNotices, unverifiedStatementNotices } from "./parsedStatements.js";

const dryRun = process.argv.includes("--dry-run");
const csvArg = process.argv.find((a) => a.startsWith("--csv="))?.slice("--csv=".length);
const file = csvArg ? path.resolve(csvArg) : path.join(resolveCfraserDir(), "cc-statements-parsed-all.csv");

async function main(): Promise<number> {
  const csv = readParsedStatementsCsv(file);
  if (!csv) {
    console.error(`No parsed statement lines in ${file} — run parse:cc-pdfs first.`);
    return 1;
  }
  const payload = canonicalStatementsPayload(csv);
  let details: CardStatementsApplyDetails;
  try {
    const result = await ingestClient().send(cardStatementKind, payload, {
      channel: "file",
      ref: path.basename(file),
    }, { dryRun });
    details = result.details as CardStatementsApplyDetails;
  } catch (err) {
    const failure = describeIngestFailure(err);
    console.error(`FAILED — ${failure}`);
    // A refused statement says what is wrong one fact per line (the statement, each figure, the
    // rows printed twice): each line is a problem the run message lists under the step.
    reportStepResult({ problems: failure.split("\n").filter((l) => l.trim()) });
    return 1;
  }
  console.log(`# ${csv.rows.length} parsed line(s) from ${path.basename(file)}${dryRun ? " — dry run" : ""}`);
  for (const line of details.report) console.log(line);
  for (const problem of details.problems) console.error(`# FAIL: ${problem}`);
  if (details.problems.length > 0) reportStepResult({ problems: details.problems });
  // Only an import that wrote judged the statements on file, and only the whole corpus judges every
  // card: a CSV named by hand may hold some of them, and would end the other cards' notices.
  if (dryRun || csvArg) return details.problems.length > 0 ? 1 : 0;
  if (details.applied) reportKeyedNotices("card-statement-unverified", unverifiedStatementNotices(details));
  if (details.problems.length === 0) {
    reportKeyedNotices("card-statement-held", heldStatementNotices(details));
    reportKeyedNotices("card-account-split", splitCardNotices(details));
  }
  return details.problems.length > 0 ? 1 : 0;
}

process.exitCode = await main();
