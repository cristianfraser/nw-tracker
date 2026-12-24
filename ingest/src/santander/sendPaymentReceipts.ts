/**
 * The send loop of `import:santander-receipts`. A receipt the server answered without applying — a
 * refusal (the paying account is not on file yet) or a conflict (applied before with another
 * payload) — is a problem of its own and stays staged; the ones after it are sent all the same.
 * Only a server that does not answer stops the loop.
 *
 * A receipt waiting for the bank's document that lists its debit (`waiting_for_bank_document`) stays
 * staged and is sent on every run. It is no failure: a hole in the mailed history may never be filled,
 * so it is a keyed notice ({@link waitingReceiptNotices}), open until the receipt settles.
 */
import path from "node:path";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { CardPaymentReceiptApplyDetails, CardPaymentReceiptPayload, IngestResult } from "nw-tracker-contracts";
import { describeIngestFailure } from "../serverApi.js";
import { sendStaged } from "../stagedFiles.js";
import { reportKeyedNotices } from "../stepResult.js";

/** How long a receipt waits unremarked: a bank posts within two business days, five days with a long weekend. */
export const RECEIPT_WAIT_NOTICE_DAYS = 5;

export async function sendPaymentReceipts<D extends { file: string }>(
  docs: readonly D[],
  o: { send(doc: D): Promise<IngestResult>; report(doc: D, details: CardPaymentReceiptApplyDetails): void }
): Promise<{ exitCode: 0 | 1; problems: string[]; waiting: D[]; answeredAll: boolean }> {
  const problems: string[] = [];
  const waiting: D[] = [];
  let answered = 0;
  const { exitCode } = await sendStaged(docs, {
    path: (d) => d.file,
    send: o.send,
    onAnsweredFailure(d, err) {
      answered++;
      problems.push(`${path.basename(d.file)}: ${describeIngestFailure(err)}`);
    },
    report(d, result) {
      answered++;
      if (result.status === "conflict") {
        problems.push(`${path.basename(d.file)}: conflict — ${result.message ?? "the server gave no reason"}`);
        return;
      }
      const details = result.details as CardPaymentReceiptApplyDetails;
      if (details.status === "waiting_for_bank_document") waiting.push(d);
      o.report(d, details);
    },
  });
  return { exitCode: problems.length > 0 ? 1 : exitCode, problems, waiting, answeredAll: answered === docs.length };
}

type WaitingReceipt = { file: string; payload: Pick<CardPaymentReceiptPayload, "paid_on" | "account_number"> };

/** One notice per payment month, newest first, of the receipts waiting longer than {@link RECEIPT_WAIT_NOTICE_DAYS}. */
export function waitingReceiptNotices(waiting: readonly WaitingReceipt[], todayYmd: string): { subject: string; text: string }[] {
  const byMonth = new Map<string, WaitingReceipt[]>();
  for (const w of waiting) {
    if (w.payload.paid_on >= addDaysIso(todayYmd, -RECEIPT_WAIT_NOTICE_DAYS)) continue;
    const month = w.payload.paid_on.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), w]);
  }
  return [...byMonth]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([month, receipts]) => ({
      subject: month,
      text:
        `${receipts.length} card payment receipt(s) of ${month} wait for the bank statement that lists the debit; nothing was written for them: ` +
        receipts.map((r) => `${r.payload.paid_on} from account ·${r.payload.account_number.slice(-4)} (${path.basename(r.file)})`).join(", ") +
        `. They are sent again on every run and settle once that account's statement is imported. If the bank has none, move the file to «imported» beside it.`,
    }));
}

/** Report this run's judgment of the waiting receipts (none staged: none waits). */
export function reportWaitingReceipts(waiting: readonly WaitingReceipt[], todayYmd: string): void {
  reportKeyedNotices("payment-receipt-waiting", waitingReceiptNotices(waiting, todayYmd));
}
