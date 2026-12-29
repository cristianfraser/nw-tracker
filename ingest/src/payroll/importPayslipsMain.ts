/**
 * Send every payslip `parse:payroll-liquidaciones` read to the server as one
 * `employment.payslips`; the server stores them and pairs each with the deposit that paid it.
 *
 *   npm run import:payroll-liquidaciones                        # store + pair
 *   npm run import:payroll-liquidaciones -- --dry-run           # report what would change, write nothing
 *   npm run import:payroll-liquidaciones -- --no-strict         # exit 0 even with unpaired payslips
 *
 * Exit status: non-zero when the server refuses the import or is not reachable, and (unless
 * --no-strict) when a payslip has no deposit, or several, or could not be booked (a `payslip-unread` notice says which).
 */
import path from "node:path";
import { employmentPayslipsKind, type EmploymentPayslipsApplyDetails } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { judgeWaitingPayslips, readyPayslips, waitingForReview } from "./payslipIntake.js";
import { heldPayslipNotices, payrollParseIndexPath, readPayrollParseIndex } from "./payslips.js";

const dryRun = process.argv.includes("--dry-run");
const strict = !process.argv.includes("--no-strict");

async function main(): Promise<number> {
  const file = payrollParseIndexPath();
  const index = readPayrollParseIndex(file);
  // What the layouts' own readers left: read by its columns, booked when it holds, else the person's.
  const judged = judgeWaitingPayslips();
  const ready = readyPayslips(judged);
  const held = [...index.held.filter((h) => !judged.some((j) => j.document === h.document)), ...waitingForReview(judged)];
  const payslips = [...index.payslips, ...ready.map((r) => r.payslip)];
  for (const h of held) console.error(`  not booked ${h.document}: ${h.reason}`);
  if (payslips.length === 0) {
    console.log("No payslip can be booked.");
    if (!dryRun) reportKeyedNotices("payslip-unread", heldPayslipNotices(held));
    reportStepResult({ nothing_to_do: held.length > 0 ? "no payslip on file can be booked" : "waits for the payslip of a copy" });
    return strict && !dryRun && held.length > 0 ? 1 : 0;
  }
  let d: EmploymentPayslipsApplyDetails;
  try {
    const result = await ingestClient().send(employmentPayslipsKind, { parser_version: index.parser_version, payslips }, {
      channel: "file",
      ref: path.basename(file),
    }, { dryRun });
    d = result.details as EmploymentPayslipsApplyDetails;
  } catch (err) {
    console.error(`FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
  // Absent from an older server.
  const refused = (d.refused ?? []).map(({ document, reason, doubts }) => ({ document, reason, code: doubts ? ("review" as const) : ("unread" as const) }));
  for (const r of refused) console.error(`  not booked ${r.document}: ${r.reason}`);
  held.push(...refused);
  if (!dryRun) {
    for (const r of ready) if (!refused.some((x) => x.document === r.payslip.document)) r.keep();
    reportKeyedNotices("payslip-unread", heldPayslipNotices(held));
  }
  if (dryRun) for (const c of d.changes) console.log(`  ${c}`);
  if (dryRun) console.log(`# dry-run: ${d.changes.length} of ${d.payslips} payslip(s) would change`);
  for (const l of d.links) console.log(`  linked ${l.document} → movement ${l.movement_id}`);
  for (const a of d.ambiguous) console.error(`  AMBIGUOUS ${a.document}: movement ids ${a.movement_ids.join(", ")}`);
  for (const u of d.unmatched) console.warn(`  unmatched ${u.document} liquido=${u.net_pay} period=${u.period_month}`);
  console.log(
    `\n=== payroll import ===\nrows=${d.payslips} linked=${d.linked} unmatched=${d.unmatched.length} ambiguous=${d.ambiguous.length} not_booked=${held.length}${dryRun ? " (dry-run)" : ""}`
  );
  return strict && !dryRun && (d.unmatched.length > 0 || d.ambiguous.length > 0 || held.length > 0) ? 1 : 0;
}

process.exitCode = await main();
