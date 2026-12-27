/**
 * The facturaciones whose card is not on file yet (`import:santander-statements`): the JSON names its
 * card by the bank's contract number, and only a document that states the plastic beside it says which
 * card that is. Such a facturación waits, staged, and is sent again on every run. Once its own mailed
 * statement is late it is a notice while that is news. Older, it is a gap in the history: one standing
 * notice lists them, and they are sent again only when the accounts on file change (`heldDocuments.ts`).
 */
import { cardStatementLateOn, ingestNoticeSubject, lateIsRecent } from "nw-tracker-contracts";
import { gapNotice, type KeyedNotice } from "../gapNotice.js";
import { reportKeyedNotices } from "../stepResult.js";

type WaitingStatement = { account: string; extracto: string; close: string };

/** The subject of the standing notice of the old facturaciones of an account no card is of. */
const OLD_WITHOUT_CARD_SUBJECT = "old-without-card";

export const isOldStatement = (w: { close: string }, todayYmd: string): boolean => !lateIsRecent(cardStatementLateOn(w.close.slice(0, 7)), todayYmd);

/** One notice per facturación that waits past the day its statement is late, while it is recent, and one of all the old. */
export function waitingStatementNotices(waiting: readonly WaitingStatement[], todayYmd: string): KeyedNotice[] {
  const old = waiting.filter((w) => isOldStatement(w, todayYmd));
  const recent = waiting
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
  return [
    ...recent,
    ...gapNotice(
      OLD_WITHOUT_CARD_SUBJECT,
      `${old.length} old Santander statement(s) are of an account no card on file is of, so their purchases are in no figure. Nothing was written for them. ` +
        `They are imported by themselves if a document ever says which card that account is. If that history will not come, close this notice: it comes back only if another joins them.`,
      old.map((w) => `statement of ${w.close}, account ·${w.account.slice(-4)}`)
    ),
  ];
}

/** What the run log says of the facturaciones that wait. */
export function waitingStatementReport(waiting: readonly WaitingStatement[], todayYmd: string): string[] {
  const old = waiting.filter((w) => isOldStatement(w, todayYmd)).length;
  const waits = waiting.length - old;
  return [
    ...(waits > 0 ? [`${waits} facturación(es) waiting for a card not on file yet: nothing written, sent again on the next run`] : []),
    ...(old > 0 ? [`history gap: ${old} old facturación(es) of an account no card on file is of: nothing written, listed in a notice, sent again when an account is created`] : []),
  ];
}

/** Report this run's judgment of the waiting facturaciones (none staged: none waits). */
export function reportWaitingStatements(waiting: readonly WaitingStatement[], todayYmd: string): void {
  reportKeyedNotices("santander-statement-waiting", waitingStatementNotices(waiting, todayYmd));
}
