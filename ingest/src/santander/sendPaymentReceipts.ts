/**
 * The send loop of `import:santander-receipts`. A receipt the server answered without applying — a
 * refusal or a conflict (applied before with another payload) — is a problem of its own and stays
 * staged; the ones after it are sent all the same. Only a server that does not answer stops the loop.
 *
 * A receipt that names a card or a paying account not on file yet arrived before the statement that
 * creates it: it waits staged and fails nothing. Whether that account ever comes, or is somebody
 * else's, no receipt says, so a recent one is a notice of its month and the old ones are a gap in the
 * history: one standing notice lists them ({@link receiptsWithoutAccountNotices}), and they are sent again
 * only when the accounts on file change (`heldDocuments.ts`).
 *
 * A receipt waiting for the bank's document that lists its debit (`waiting_for_bank_document`) stays
 * staged and is sent on every run. It is no failure: a hole in the mailed history may never be filled,
 * so it is a keyed notice ({@link waitingReceiptNotices}), open until the receipt settles.
 */
import path from "node:path";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { lateIsRecent, type CardPaymentReceiptApplyDetails, type CardPaymentReceiptPayload, type IngestResult } from "nw-tracker-contracts";
import { describeIngestFailure } from "../serverApi.js";
import { sendStaged } from "../stagedFiles.js";
import { reportKeyedNotices } from "../stepResult.js";
import { gapNotice, type KeyedNotice } from "../gapNotice.js";

/** How long a receipt waits unremarked: a bank posts within two business days, five days with a long weekend. */
export const RECEIPT_WAIT_NOTICE_DAYS = 5;

export async function sendPaymentReceipts<D extends { file: string }>(
  docs: readonly D[],
  o: { send(doc: D): Promise<IngestResult>; report(doc: D, details: CardPaymentReceiptApplyDetails): void }
): Promise<{ exitCode: 0 | 1; problems: string[]; waiting: D[]; withoutAccount: D[]; answeredAll: boolean }> {
  const problems: string[] = [];
  const waiting: D[] = [];
  const withoutAccount: D[] = [];
  let answered = 0;
  const { exitCode } = await sendStaged(docs, {
    path: (d) => d.file,
    send: o.send,
    onAccountNotKnown(d) {
      answered++;
      withoutAccount.push(d);
    },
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
  return { exitCode: problems.length > 0 ? 1 : exitCode, problems, waiting, withoutAccount, answeredAll: answered === docs.length };
}

type WaitingReceipt = { file: string; payload: Pick<CardPaymentReceiptPayload, "paid_on" | "account_number" | "card_last4" | "amount_clp"> };

/** The subject of the standing notice of the old receipts of a card or account not on file. */
const OLD_WITHOUT_ACCOUNT_SUBJECT = "old-without-account";

export const isOldReceipt = (r: { payload: Pick<CardPaymentReceiptPayload, "paid_on"> }, todayYmd: string): boolean => !lateIsRecent(r.payload.paid_on, todayYmd);

/** The receipts waiting longer than {@link RECEIPT_WAIT_NOTICE_DAYS} by payment month, newest first. */
function overdueByMonth(waiting: readonly WaitingReceipt[], todayYmd: string): [string, WaitingReceipt[]][] {
  const byMonth = new Map<string, WaitingReceipt[]>();
  for (const w of waiting) {
    if (w.payload.paid_on >= addDaysIso(todayYmd, -RECEIPT_WAIT_NOTICE_DAYS)) continue;
    const month = w.payload.paid_on.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), w]);
  }
  return [...byMonth].sort(([a], [b]) => b.localeCompare(a));
}

/** One notice per payment month, newest first, of the receipts that wait for the bank's document. */
export function waitingReceiptNotices(waiting: readonly WaitingReceipt[], todayYmd: string): { subject: string; text: string }[] {
  return overdueByMonth(waiting, todayYmd)
    .map(([month, receipts]) => ({
      subject: month,
      text:
        `${receipts.length} card payment receipt(s) of ${month} wait for the bank statement that lists the debit; nothing was written for them: ` +
        receipts.map((r) => `${r.payload.paid_on} from account ·${r.payload.account_number.slice(-4)} (${path.basename(r.file)})`).join(", ") +
        `. They are sent again on every run and settle once that account's statement is imported. If the bank has none, move the file to «imported» beside it.`,
    }));
}

/** The receipts whose card or paying account is not on file: one notice per payment month of the recent ones, and one of all the old. */
export function receiptsWithoutAccountNotices(withoutAccount: readonly WaitingReceipt[], todayYmd: string): KeyedNotice[] {
  const old = withoutAccount.filter((w) => isOldReceipt(w, todayYmd));
  const recent = withoutAccount.filter((w) => !isOldReceipt(w, todayYmd));
  const months = overdueByMonth(recent, todayYmd).map(([month, receipts]) => ({
    subject: `${month}-account`,
    text:
      `${receipts.length} card payment receipt(s) of ${month} name a card or a paying account that is not on file; nothing was written for them: ` +
      receipts
        .map((r) => `${r.payload.paid_on} from account ·${r.payload.account_number.slice(-4)} to card ·${r.payload.card_last4 ?? "?"} (${path.basename(r.file)})`)
        .join(", ") +
      `. They are sent again on every run and settle once the statement that creates it is imported. If it is not yours, move the file to «imported» beside it.`,
  }));
  return [
    ...months,
    ...gapNotice(
      OLD_WITHOUT_ACCOUNT_SUBJECT,
      `${old.length} old card payment receipt(s) name a card or a paying account with no document on file, so the payments are in no balance. ` +
        `Nothing was written for them. They are applied by themselves if that card or account is ever created from its statement. ` +
        `If they are somebody else's, move their files from «santander-payment-receipts» to «imported» inside it, or close this notice: it comes back only if another joins them.`,
      old.map((r) => `${r.payload.paid_on} ${r.payload.amount_clp} clp from account ·${r.payload.account_number.slice(-4)} to card ·${r.payload.card_last4 ?? "?"}`)
    ),
  ];
}

/** What the run log says of the receipts whose card or account is not on file. */
export function receiptsWithoutAccountReport(withoutAccount: readonly WaitingReceipt[], todayYmd: string): string[] {
  const old = withoutAccount.filter((w) => isOldReceipt(w, todayYmd));
  const waits = withoutAccount.length - old.length;
  return [
    ...(waits > 0 ? [`${waits} receipt(s) waiting for a card or account not on file yet: nothing written, sent again on the next run`] : []),
    ...(old.length > 0 ? [`history gap: ${old.length} old receipt(s) name a card or account with no document on file: nothing written, listed in a notice, sent again when an account is created`] : []),
  ];
}

/** Report this run's judgment of the waiting receipts (none staged: none waits). */
export function reportWaitingReceipts(o: { waiting: readonly WaitingReceipt[]; withoutAccount: readonly WaitingReceipt[] }, todayYmd: string): void {
  reportKeyedNotices("payment-receipt-waiting", [...waitingReceiptNotices(o.waiting, todayYmd), ...receiptsWithoutAccountNotices(o.withoutAccount, todayYmd)]);
}
