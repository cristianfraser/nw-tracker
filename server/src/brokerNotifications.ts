import type { BrokerNotification } from "nw-tracker-contracts";
import { chileWallClockAt } from "./chileDate.js";
import { isHomeCurrency } from "./displayUnits.js";

/**
 * Broker money notifications as the feeder sends them (`broker.notifications`): what the
 * notification stated, never what it means for the ledger. This module holds the two server
 * judgments on top — whether a notification states enough to book a movement, and whether a
 * Racional notification still needs the browser crawl to describe it.
 */

/** Oldest mail first; two sent at one time go by message id, never by the order they were read in. */
export function byMailTime(a: Pick<BrokerNotification, "occurred_at" | "message_id">, b: Pick<BrokerNotification, "occurred_at" | "message_id">): number {
  // By code unit, as SQLite compares the same two columns (`movementEventTimes.ts`).
  const [x, y] = [`${a.occurred_at} ${a.message_id}`, `${b.occurred_at} ${b.message_id}`];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Fields each kind needs before it can be booked; without them a notification is a nudge. */
const REQUIRED_FIELDS: Record<BrokerNotification["kind"], (keyof BrokerNotification)[]> = {
  dividend: ["ticker", "amount"],
  buy: ["amount", "units"],
  sell: ["amount", "units"],
  wallet_funded: ["amount"],
  deposit: ["amount"],
  portfolio_buy: ["amount"],
  withdrawal_paid: ["amount"],
  cash_returned: ["amount"],
  withdrawal_requested: ["amount", "gross_amount", "currency", "destination_account", "due_on"],
  withdrawal_cancelled: ["goal_name", "amount", "currency", "requested_at"],
  stock_split: ["ticker", "units", "units_after"],
  goal_investment: ["amount", "currency", "allocations", "funded_from"],
  goal_transfer: ["amount", "currency", "goal_name", "to_goal_name", "units"],
  deposit_announced: ["amount", "currency"],
};

/**
 * A home-currency withdrawal request (Fintual's «Pediste retirar …») is a pending arrival, not a
 * wire: no gross figure, but the goal, the request minute, the expected day, whether the amount is
 * final and where the money goes (a bank account it names, or the broker's own balance).
 */
const HOME_CURRENCY_REQUEST_FIELDS: (keyof BrokerNotification)[] = [
  "amount",
  "currency",
  "goal_name",
  "requested_at",
  "due_on",
  "amount_final",
  "paid_to",
];

/** Whether a notification is a withdrawal request in the home currency (a pending arrival's source). */
export function isHomeCurrencyWithdrawalRequest(n: BrokerNotification): boolean {
  return n.kind === "withdrawal_requested" && n.currency != null && isHomeCurrency(n.currency);
}

function requiredFields(n: BrokerNotification): (keyof BrokerNotification)[] {
  if (!isHomeCurrencyWithdrawalRequest(n)) return REQUIRED_FIELDS[n.kind];
  return n.paid_to === "bank" ? [...HOME_CURRENCY_REQUEST_FIELDS, "destination_account"] : HOME_CURRENCY_REQUEST_FIELDS;
}

/**
 * Whether the notification states everything its movement needs. Racional's dividend mail
 * states only a gross figure (`gross_amount`, before the 15% US withholding it never credits),
 * so it is never bookable: the crawl reads the net from Racional's own dividend record.
 */
export function brokerNotificationIsBookable(n: BrokerNotification): boolean {
  return requiredFields(n).every((f) => n[f] != null && n[f] !== "");
}

/** The Chile calendar day a notification was sent — the day the broker booked the event. */
export function notificationChileYmd(n: BrokerNotification): string {
  return chileWallClockAt(new Date(n.occurred_at)).ymd;
}

/** The Chile day the event happened: the one the notification prints, else the day it was sent. */
export function notificationEventYmd(n: BrokerNotification): string {
  return n.executed_on ?? notificationChileYmd(n);
}

export type RacionalFetchDecision = {
  needed: boolean;
  reasons: string[];
  /** Notifications that are not bookable (the crawl's to describe). */
  nudges: number;
  /** Nudges a clean crawl already answered. */
  answered: number;
};

/**
 * Whether the Racional browser must open: a nudge mailed after the last crawl imported with
 * nothing left to fix (`broker_read_coverage`), or the monthly portafolio comisión, which sends no mail.
 * Notifications are all re-sent every run, so without the coverage check one dividend mail
 * would ask for a crawl every night (it did, 2026-09-18 → 09-27).
 */
export function racionalFetchDecision(
  notifications: readonly BrokerNotification[],
  cleanCrawlAt: string | null,
  comision: { due: boolean; reason: string | null },
  alsoNeeded: readonly string[] = []
): RacionalFetchDecision {
  const nudges = notifications.filter((n) => !brokerNotificationIsBookable(n));
  const covered = cleanCrawlAt == null ? null : Date.parse(cleanCrawlAt);
  if (covered != null && Number.isNaN(covered)) throw new Error(`Racional clean_crawl_at "${cleanCrawlAt}" is not a timestamp`);
  const open = nudges.filter((n) => covered == null || Date.parse(n.occurred_at) >= covered);
  const reasons = open.map((n) => `${notificationChileYmd(n)} ${n.kind}: ${n.subject}`);
  if (comision.due && comision.reason) reasons.push(comision.reason);
  reasons.push(...alsoNeeded);
  return { needed: reasons.length > 0, reasons, nudges: nudges.length, answered: nudges.length - open.length };
}
