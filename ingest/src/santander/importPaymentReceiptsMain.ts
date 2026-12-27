/**
 * Send the Santander payment receipts `fetch:santander-docs` staged to the server, one
 * `card.payment_receipt` each (source ref = the mail's message id).
 *
 *   npm run import:santander-receipts -w nw-tracker-ingest              # send
 *   npm run import:santander-receipts -w nw-tracker-ingest -- --dry-run # parse + report only
 *
 * The server re-dates the matching checking debit, or synthesizes the payment when the bank's
 * documents do not reach its day yet. A resolved receipt (re-dated, already dated, synthesized) is
 * archived to `imported/`; an ambiguous one, or one waiting for the bank's document that lists its
 * debit or for the statement that creates its card or account, stays staged and is sent again on the
 * next run (an old one only when an account was created since: `heldDocuments.ts`). A receipt that does not parse, or that the server refuses or answers with a conflict, stays staged and fails the step
 * once the others are sent (`sendPaymentReceipts.ts`). The server-side alarm for synthesized
 * payments missing from the bank's documents runs separately (`check:synthetic-cc-payments`).
 */
import fs from "node:fs";
import path from "node:path";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { cardPaymentReceiptKind, type CardPaymentReceiptPayload } from "nw-tracker-contracts";
import { receiptsStagingDir } from "../email/santanderDocs.js";
import { heldDocuments } from "../heldDocuments.js";
import { ingestClient } from "../serverApi.js";
import { listStagedReceiptFiles, santanderPaymentReceiptPayload, type StagedPaymentReceipt } from "./paymentReceipts.js";
import { isOldReceipt, receiptsWithoutAccountReport, reportWaitingReceipts, sendPaymentReceipts } from "./sendPaymentReceipts.js";
import { reportStepResult } from "../stepResult.js";

const dryRun = process.argv.includes("--dry-run");

function line(p: CardPaymentReceiptPayload, status: string, detail: string): string {
  const amount = `${p.amount_clp} clp${p.amount_usd != null ? ` (USD ${p.amount_usd})` : ""}`;
  return `  ${p.paid_on}  ${p.debt_currency.padEnd(3)} ·${p.card_last4 ?? "????"}  ${amount.padStart(24)}  [${status}] ${detail}`;
}

async function main(): Promise<number> {
  const files = listStagedReceiptFiles();
  if (files.length === 0) {
    console.log("No staged Santander payment receipts.");
    reportStepResult({ nothing_to_do: "no staged receipts" });
    if (!dryRun) reportWaitingReceipts({ waiting: [], withoutAccount: [] }, chileDayOf(new Date()));
    return 0;
  }
  // A receipt that does not parse stays staged and fails the step; the others are sent.
  const problems: string[] = [];
  const docs = files.flatMap((file) => {
    // json-ok: staged by this repo's own fetcher; the payload built from it is zod-parsed below
    const staged = JSON.parse(fs.readFileSync(file, "utf8")) as StagedPaymentReceipt;
    try {
      return [{ file, staged, payload: cardPaymentReceiptKind.payload.parse(santanderPaymentReceiptPayload(staged)) }];
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
      return [];
    }
  });
  for (const p of problems) console.error(`# UNREADABLE: ${p}`);
  if (problems.length > 0) reportStepResult({ problems });
  if (dryRun) {
    for (const d of docs) console.log(line(d.payload, "dry run", "not sent"));
    return problems.length > 0 ? 1 : 0;
  }
  const client = ingestClient();
  const today = chileDayOf(new Date());
  const { send, held, record } = await heldDocuments(receiptsStagingDir(), docs, {
    name: (d) => path.basename(d.file),
    isOld: (d) => isOldReceipt(d, today),
    accountsOnFile: () => client.accountsOnFile(),
  });
  // An ambiguous or waiting receipt comes back with `retry`: it stays staged and is sent again next run.
  const { exitCode, problems: notApplied, waiting, withoutAccount: refused, answeredAll } = await sendPaymentReceipts(send, {
    send: (d) =>
      client.send(cardPaymentReceiptKind, d.payload, {
        channel: "email",
        ref: d.staged.message_id,
        label: d.staged.subject,
        ...(Number.isNaN(Date.parse(d.staged.date)) ? {} : { fetched_at: d.staged.date }),
      }),
    report: (d, details) => console.log(line(d.payload, details.status, details.detail)),
  });
  record(refused);
  const withoutAccount = [...held, ...refused];
  if (waiting.length > 0) console.log(`${waiting.length} receipt(s) waiting for the bank's document: nothing written, sent again on the next run`);
  for (const said of receiptsWithoutAccountReport(withoutAccount, today)) console.log(said);
  // A loop the server cut short judged only some of them.
  if (answeredAll) reportWaitingReceipts({ waiting, withoutAccount }, today);
  if (notApplied.length > 0) reportStepResult({ problems: notApplied });
  return problems.length > 0 ? 1 : exitCode;
}

process.exitCode = await main();
