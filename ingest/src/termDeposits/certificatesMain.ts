/**
 * Send the bank's yearly deposit certificates to the server (`santanderCertificate.ts`).
 *
 *   npm run import:term-deposit-certificates -w nw-tracker-ingest [-- --dry-run] [--all]
 *
 * `--all` sends the ones already taken too (a database rebuilt from the files). A certificate that
 * does not read or disagrees with what is stored is a keyed notice, not a failure: nothing changes
 * until a person settles it. A failed send fails the step. The others still go.
 */
import path from "node:path";
import { termDepositCertificateKind, type TermDepositCertificateApplied } from "nw-tracker-contracts";
import { sendEachItem } from "../email/pendingSend.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { depositCertificatePayload, depositCertificatesToSend, markDepositCertificateSent, pendingCertificateNotices, readDepositCertificates } from "./santanderCertificate.js";

const dryRun = process.argv.includes("--dry-run");

async function main(): Promise<number> {
  const files = depositCertificatesToSend(process.argv.includes("--all"));
  if (files.length === 0) {
    log("No deposit certificate to send.");
    if (!dryRun) reportKeyedNotices("deposit-certificate-pending", []);
    reportStepResult({ nothing_to_do: "no new certificate" });
    return 0;
  }
  const problems: string[] = [];
  const notices: string[] = [];
  const pending: { file: string; reason: string }[] = [];
  const read = readDepositCertificates(files).flatMap((c, i) => {
    const file = files[i]!; // convention-ok: the parser answers one entry per file, in order
    if (c.parse_status === "error") {
      pending.push({ file, reason: c.parse_error });
      return [];
    }
    const { payload, otherRows } = depositCertificatePayload(c);
    if (otherRows > 0) notices.push(`${path.basename(file)}: ${otherRows} row(s) are no term deposit and were not imported`);
    return [{ file, payload }];
  });
  const client = ingestClient();
  const { outcomes } = await sendEachItem(read, ({ file, payload }) =>
    client.send(
      termDepositCertificateKind,
      payload,
      { channel: "file", ref: `${payload.bank}-1890-${payload.year}-${payload.certificate_number}-v${termDepositCertificateKind.schema_version}`, label: path.basename(file) },
      { dryRun }
    )
  );
  let staged = 0;
  let inserted = 0;
  for (const o of outcomes) {
    const { file, payload } = o.item;
    if (o.kind === "conflict") {
      pending.push({ file, reason: o.message });
      continue;
    }
    if (o.kind === "failed") {
      problems.push(`${path.basename(file)}: ${o.message}`);
      continue;
    }
    log(`  ${payload.year}: ${payload.periods.length} period(s) — ${dryRun ? "dry run" : o.result.status}`);
    if (o.result.status === "applied") {
      const a = o.result.details as TermDepositCertificateApplied;
      staged++;
      inserted += a.rows_changed;
      log(`    ${a.confirmed.length} deposit(s) the mails state too, ${a.only_in_certificate.length} only here`);
      for (const d of a.added_before) {
        notices.push(`deposit ${d.deposit_number}: its periods from ${d.from} to ${d.to} were added, ${d.paid_on ? `paid by the checking debit of ${d.paid_on}` : "with no checking debit on file (opening balance)"}`);
      }
      for (const d of a.open_differences) {
        notices.push(`deposit ${d.deposit_number}: renewed on ${d.on} for ${d.principal}, not for the ${d.payout} it had reached, and no checking line of the difference is on file: booked as stated`);
      }
      if (a.interest_check?.status === "differs") notices.push(`${payload.year}: the bank interest does not agree — ${a.interest_check.differences.join("; ")}`);
      const missing = a.interest_check ? a.interest_check.informants - a.interest_check.payers : 0;
      if (missing > 0) notices.push(`${payload.year}: the SII counts ${missing} more informant(s) of bank interest than the app has`);
      if (a.only_in_receipts.length > 0) notices.push(`the certificate of ${payload.year} does not list deposit(s) ${a.only_in_receipts.join(", ")}, which the bank's mails say ended that year`);
    }
    if (!dryRun && o.kind === "final") markDepositCertificateSent(file);
  }
  const standing = pendingCertificateNotices(pending);
  for (const line of [...problems, ...standing.map((n) => n.text), ...notices]) log(line);
  if (!dryRun) reportKeyedNotices("deposit-certificate-pending", standing);
  reportStepResult({ staged, inserted, ...(problems.length > 0 ? { problems } : {}), ...(notices.length > 0 ? { notices } : {}) });
  return problems.length > 0 ? 1 : 0;
}

process.exitCode = await main().catch((err: unknown) => {
  log(`FAILED — ${describeIngestFailure(err)}`);
  return 1;
});
