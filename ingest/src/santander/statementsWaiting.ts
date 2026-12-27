/**
 * The facturaciones whose card is not on file yet (`import:santander-statements`): the JSON names its
 * card by the bank's contract number, and only a document that states the plastic beside it says which
 * card that is. Such a facturación waits, staged, and is sent again on every run. Once its own mailed
 * statement is late it is a notice while that is news; older, it is a gap in the history, said in the log.
 */
import { cardStatementLateOn, ingestNoticeSubject, lateIsRecent } from "nw-tracker-contracts";
import { reportKeyedNotices } from "../stepResult.js";

type WaitingStatement = { account: string; extracto: string; close: string };

/** One notice per facturación that waits past the day its statement is late, while it is recent. */
export function waitingStatementNotices(waiting: readonly WaitingStatement[], todayYmd: string): { subject: string; text: string }[] {
  return waiting
    .filter((w) => {
      const late = cardStatementLateOn(w.close.slice(0, 7));
      return late <= todayYmd && lateIsRecent(late, todayYmd);
    })
    .map((w) => ({
      subject: ingestNoticeSubject(w.account.slice(-4), w.close.slice(0, 7)),
      text:
        `The Santander statement of ${w.close} for account ·${w.account.slice(-4)} is not imported: no card on file is of that account. ` +
        `It is sent again on every run, and settles once the bank's product summary or the card's mailed statement says which card it is.`,
    }));
}

/** What the run log says of the facturaciones that wait. */
export function waitingStatementReport(waiting: readonly WaitingStatement[], todayYmd: string): string[] {
  const old = waiting.filter((w) => !lateIsRecent(cardStatementLateOn(w.close.slice(0, 7)), todayYmd)).length;
  const waits = waiting.length - old;
  return [
    ...(waits > 0 ? [`${waits} facturación(es) waiting for a card not on file yet: nothing written, sent again on the next run`] : []),
    ...(old > 0 ? [`history gap: ${old} old facturación(es) of an account no card on file is of: nothing written, sent again on the next run`] : []),
  ];
}

/** Report this run's judgment of the waiting facturaciones (none staged: none waits). */
export function reportWaitingStatements(waiting: readonly WaitingStatement[], todayYmd: string): void {
  reportKeyedNotices("santander-statement-waiting", waitingStatementNotices(waiting, todayYmd));
}
