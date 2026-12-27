/**
 * A bank session's data whose card or account no document on file names yet (`sendStaged`'s
 * `waitForAccount`): the import passes and the capture waits, staged, for the statement or cartola that
 * creates it. Waiting longer than a bank takes to send one, it is a notice until it is imported.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { KeyedNotice } from "../gapNotice.js";
import { reportKeyedNotices } from "../stepResult.js";

/** The bank mails a cartola and a statement once a month: past this, the one that was to come did not. */
const FEED_WAIT_NOTICE_DAYS = 35;

export type BankFeed = "santander-cards" | "santander-checking-usd";

const FEED_NAMES: Record<BankFeed, string> = {
  "santander-cards": "Santander card listing",
  "santander-checking-usd": "Santander dollar account listing",
};

/** The oldest capture waits: `fetchedAt` as it states it; one that states none that reads is reported at once. */
export type WaitingFeed = { fetchedAt: string | null; notKnown: string };

export function waitingFeedNotices(feed: BankFeed, waiting: WaitingFeed | null, todayYmd: string): KeyedNotice[] {
  if (waiting == null) return [];
  const read = waiting.fetchedAt == null || Number.isNaN(Date.parse(waiting.fetchedAt)) ? null : waiting.fetchedAt.slice(0, 10);
  if (read != null && read >= addDaysIso(todayYmd, -FEED_WAIT_NOTICE_DAYS)) return [];
  return [
    {
      subject: feed,
      text:
        `The ${FEED_NAMES[feed]}${read == null ? "" : ` read on ${read}`} is not imported, nor any later one: ${waiting.notKnown}. ` +
        `It is sent again on every run, and is imported once a statement or a cartola on file says which card or account it is.`,
    },
  ];
}

/** Report this run's judgment of the feed (nothing waiting: its notice ends). */
export function reportWaitingFeed(feed: BankFeed, waiting: WaitingFeed | null, todayYmd: string): void {
  reportKeyedNotices("bank-feed-waiting", waitingFeedNotices(feed, waiting, todayYmd), process.env, { subjectPrefixes: [feed] });
}
