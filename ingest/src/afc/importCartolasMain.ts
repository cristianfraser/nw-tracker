/**
 * Send the AFC cartolas the mail brought, alone (`unemployment_fund.documents` with no certificate):
 *
 *   npm run import:afc-cartolas -w nw-tracker-ingest               # report only
 *   npm run import:afc-cartolas -w nw-tracker-ingest -- --apply
 *
 * The step of an installation that reads the mail and does not sign in to the AFC's site; where it
 * does, the nightly read (`fetch.ts`) sends the same cartolas beside the certificate of
 * contributions. Until a certificate has come, the cartolas' balances are the account's value; after
 * one, they confirm it. Every staged cartola is sent on each run, and one already in the account
 * changes nothing. One the server cannot use is answered with why: that is this step's result, not a
 * failure. One that does not parse is a problem of the step (exit 1), after the others were sent.
 */
import { unemploymentFundDocumentsKind, type UnemploymentFundDocumentsApplyDetails } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { unemploymentFundDocumentsPayload } from "./documents.js";
import { readStagedAfcCartolas } from "./stagedCartolas.js";

async function main(): Promise<number> {
  const apply = process.argv.includes("--apply");
  const { files, cartolas, unreadable } = readStagedAfcCartolas();
  const problems = unreadable.map((u) => `${u.file} not read: ${u.error}`);
  for (const p of problems) log(`AFC: cartola ${p}`);
  if (cartolas.length === 0 && problems.length > 0) {
    reportStepResult({ problems });
    return 1;
  }
  if (cartolas.length === 0) {
    log("AFC: no cartola staged from the mail");
    reportStepResult({ nothing_to_do: "no cartola staged from the mail" });
    return 0;
  }
  log(`AFC: ${cartolas.length} mailed cartola(s) (${files.join(", ")})`);
  try {
    const result = await ingestClient().send(
      unemploymentFundDocumentsKind,
      unemploymentFundDocumentsPayload(null, cartolas),
      { channel: "email", ref: "afc-cartolas", label: "AFC cartolas", fetched_at: new Date().toISOString() },
      { dryRun: !apply }
    );
    const d = result.details as UnemploymentFundDocumentsApplyDetails;
    for (const line of d.report) log(`  ${line}`);
    const waiting = d.waiting ?? [];
    const inserted = d.rows_written ?? 0;
    for (const w of waiting) log(`AFC: the cartola to ${w.period_to} was not used: ${w.reason}`);
    if (problems.length > 0) {
      reportStepResult({ ...(inserted > 0 ? { inserted } : {}), problems });
      return 1;
    }
    reportStepResult(inserted > 0 ? { inserted } : { nothing_to_do: waiting.length > 0 ? `${waiting.length} cartola(s) could not be used` : "every cartola is already in the account" });
    return 0;
  } catch (err) {
    log(`AFC cartolas FAILED: ${describeIngestFailure(err)}`);
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}`] });
    return 1;
  }
}

process.exitCode = await main();
