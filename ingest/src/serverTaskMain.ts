/**
 * Run one of the server's tasks (`POST /api/ingest/tasks/<task>`, `contracts/tasks.ts`) and print
 * its report — the step a run takes after the card feed or the receipts land.
 *
 *   npm run server-task -w nw-tracker-ingest -- cc_payment_mirrors [--dry-run]
 *   npm run server-task -w nw-tracker-ingest -- synthetic_cc_payments_check
 *   npm run server-task -w nw-tracker-ingest -- cc_bank_cupo_check [--recheck | --recheck=<issuer>]
 *   npm run server-task -w nw-tracker-ingest -- transfer_notices_settle | incoming_wires_settle | utility_bills_settle | term_deposits_settle [--dry-run]
 *   npm run server-task -w nw-tracker-ingest -- utility_bills_settle --no-alarms   # an overdue bill does not fail (hourly)
 *
 * The root scripts `convert:cc-payment-mirrors`, `check:synthetic-cc-payments` and
 * `check:cc-bank-cupo` call it. Exit status: 1 when the task fails or the server refuses or is
 * down, 2 on an unknown task.
 */
import { INGEST_TASK_NAMES, type IngestTaskName } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "./serverApi.js";
import { reportStepResult } from "./stepResult.js";

async function main(): Promise<number> {
  const task = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!task || !(INGEST_TASK_NAMES as readonly string[]).includes(task)) {
    console.error(`Usage: server-task <${INGEST_TASK_NAMES.join(" | ")}> [--dry-run] [--recheck | --recheck=<issuer>] [--no-alarms]`);
    return 2;
  }
  // `--recheck=<issuer>`: judge again only that bank's latest reading (the one the run just read).
  const recheckIssuer = process.argv.find((a) => a.startsWith("--recheck="))?.slice("--recheck=".length);
  try {
    const result = await ingestClient().runTask(task as IngestTaskName, {
      dry_run: process.argv.includes("--dry-run"),
      recheck: process.argv.includes("--recheck"),
      ...(recheckIssuer !== undefined ? { recheck_issuer: recheckIssuer } : {}),
      // Sent only when asked: absent is the task's default (alarms on).
      ...(process.argv.includes("--no-alarms") ? { alarms: false } : {}),
    });
    for (const line of result.report) (result.ok ? console.log : console.error)(line);
    // A notice reaches the run message through the step result; the step still passes.
    if (result.notices && result.notices.length > 0) {
      for (const n of result.notices) console.log(`NOTICE — ${n}`);
      reportStepResult({ notices: result.notices });
    }
    if (result.logged && result.logged.length > 0) reportStepResult({ logged: result.logged });
    // A keyed notice (and the families the task judged) reaches the server with the step's report.
    if (result.keyed_notices) {
      for (const n of result.keyed_notices.notices) console.log(`NOTICE (${n.key}) — ${n.text}`);
      reportStepResult({ keyed_notices: result.keyed_notices });
    }
    // What a settle task wrote (movements from mail, booked wires, bill rows filed): the hourly poll's activity.
    if (result.inserted != null) reportStepResult({ inserted: result.inserted });
    // A failed task that says why (the settle tasks): its lines are the step's problems.
    if (!result.ok && result.problems && result.problems.length > 0) reportStepResult({ problems: result.problems });
    return result.ok ? 0 : 1;
  } catch (err) {
    console.error(`FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
}

process.exitCode = await main();
