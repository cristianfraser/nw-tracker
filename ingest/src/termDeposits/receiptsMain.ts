/**
 * Send the bank's term-deposit (DAP) receipts to the server as `term_deposit.receipt`; the server
 * creates the deposit account when there is none and books what the receipts state.
 *
 *   npm run import:term-deposits -w nw-tracker-ingest [-- --dry-run]
 *
 * Read as a mail stream (`email/mailCursor.ts`), one request per mail. With no cursor yet the first
 * run reads years back, not weeks: a deposit still open today may have been placed long ago, and a
 * new install has nothing but these mails to know it by.
 * Reports the receipts the server had not seen as `staged` and the ledger rows they changed as
 * `inserted`. A receipt that does not decode, a conflict or a failed send fails the step; the other
 * receipts still go.
 */
import { termDepositReceiptKind, type TermDepositReceiptPayload, type TermDepositSettlement } from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { readMailStream } from "../email/mailCursor.js";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails } from "../email/pendingSend.js";
import { log } from "../log.js";
import { ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { decodeSantanderTermDepositReceipt, SANTANDER_TERM_DEPOSIT_ARCHIVE, SANTANDER_TERM_DEPOSIT_STREAM } from "./santanderReceiptMail.js";

const dryRun = process.argv.includes("--dry-run");
/** The stream's window and the bound of its full history: a deposit's receipts are read five years back. */
const BOOTSTRAP_DAYS = 5 * 366;

type Receipt = { mail: ArchivedMail; payload: TermDepositReceiptPayload };

const describe = (p: TermDepositReceiptPayload) => `${p.deposit_number} ${p.event} ${p.start_on} → ${p.end_on} $${p.principal} → $${p.payout}${p.renewable ? " (renewable)" : ""}`;

function decode(mail: ArchivedMail): Receipt | null {
  const decoded = decodeSantanderTermDepositReceipt(mail);
  return decoded ? { mail, payload: termDepositReceiptKind.payload.parse(decoded) } : null;
}

async function main(session: MailSession): Promise<number> {
  const spec = { ...SANTANDER_TERM_DEPOSIT_ARCHIVE, stream: SANTANDER_TERM_DEPOSIT_STREAM, bootstrapDays: BOOTSTRAP_DAYS, fullHistoryDays: BOOTSTRAP_DAYS };
  const read = await readMailStream(session, spec, { dryRun });
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads: [{ label: spec.label, read }],
    mails: read.pending.map((pending) => ({ source: null, stream: spec.stream, label: spec.label, pending })),
    decode: (m) => {
      const receipt = decode(m.pending.mail);
      if (dryRun && receipt) log(`  ${describe(receipt.payload)} — dry run, not sent`);
      return receipt;
    },
    assemble: (decoded) => groupDecoded(decoded, (r: Receipt) => r.mail.message_id),
    perItem: true,
    send: client ? ([r]) => client.send(termDepositReceiptKind, r!.payload, { channel: "email", ref: r!.mail.message_id, label: r!.mail.subject }) : null,
  });
  let fresh = 0;
  let changed = 0;
  for (const a of sent.answers) {
    if (a.result.status === "conflict") continue;
    log(`  ${describe(a.items[0]!.item.payload)} — ${a.result.status}`);
    if (a.result.status !== "applied") continue;
    fresh++;
    changed += (a.result.details as TermDepositSettlement).rows_changed;
  }
  for (const p of sent.problems) log(p);
  reportStepResult({ staged: fresh, inserted: changed, ...(sent.problems.length > 0 ? { problems: sent.problems.slice(0, 20) } : {}) });
  return sent.problems.length > 0 ? 1 : 0;
}

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
