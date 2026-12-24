/**
 * Send the AFC cartolas the mail brought, alone (`unemployment_fund.documents` with no certificate):
 *
 *   npm run import:afc-cartolas -w nw-tracker-ingest               # report only
 *   npm run import:afc-cartolas -w nw-tracker-ingest -- --apply
 *
 * The step of an installation that reads the mail and does not sign in to the AFC's site; where it
 * does, the nightly read (`fetch.ts`) sends the same cartolas beside the certificate of
 * contributions. A cartola books the fund's commission at its two printed balances, on top of the
 * contributions in the ledger, which only the certificate prints. So one whose period the ledger
 * does not cover is answered as waiting and changes nothing: that is this step's result, not a
 * failure, and every staged cartola is sent again on each run until it is taken. One that does not
 * parse is a problem of the step (exit 1), after the others were sent.
 */
import { unemploymentFundDocumentsKind, type UnemploymentFundDocumentsApplyDetails } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { unemploymentFundDocumentsPayload, waitingCartolaNotices } from "./documents.js";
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
    if (apply) reportKeyedNotices("afc-cartola-waiting", []);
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
    if (apply) reportKeyedNotices("afc-cartola-waiting", waitingCartolaNotices(waiting));
    const inserted = d.report.reduce((n, line) => n + Number(/true-ups: inserted (\d+)/.exec(line)?.[1] ?? 0), 0);
    if (waiting.length > 0) {
      log(`AFC: ${waiting.length} cartola(s) wait for the certificate of contributions, which only the AFC's site gives (npm run setup, the AFC step; or import:afc-cert with a downloaded one)`);
    }
    if (problems.length > 0) {
      reportStepResult({ ...(inserted > 0 ? { inserted } : {}), problems });
      return 1;
    }
    reportStepResult(inserted > 0 ? { inserted } : { nothing_to_do: waiting.length > 0 ? `${waiting.length} cartola(s) wait for the certificate of contributions` : "every cartola is already in the ledger" });
    return 0;
  } catch (err) {
    log(`AFC cartolas FAILED: ${describeIngestFailure(err)}`);
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}`] });
    return 1;
  }
}

process.exitCode = await main();
