/**
 * Money asked for that has not landed yet (`pending_arrivals`, `server/src/pendingArrivals.ts`):
 * a record of a promise, never a movement — no balance, flow or valuation reads it.
 */
import type { Money } from "./flows.js";

/** Where a pending arrival was learned from. */
export type PendingArrivalSource = "fintual_mail" | "racional_crawl" | "manual" | "tax_refund";

export interface PendingArrivalDto {
  id: number;
  source: PendingArrivalSource;
  /** The source's own identity (a mail's Message-ID). */
  source_ref: string;
  /** When the money was asked for (ISO UTC). */
  requested_at: string;
  /** The account the money leaves (a goal, a wallet); null when it is outside the app. */
  from_account_id: number | null;
  /** Provenance for humans: the goal and fund as the source printed them. */
  from_label: string;
  /** The account the money lands in; null when the source names none the app knows (not written today). */
  to_account_id: number | null;
  /** In its own currency. */
  amount: Money;
  /** False when the source says the paid amount may still vary (a Fintual retiro to the balance). */
  amount_final: boolean;
  /** The day the money is expected (ISO). */
  expected_on: string;
  /** True when the source states the day; false when the app worked it out. */
  expected_on_stated: boolean;
  /** Until when the request may still be cancelled at its source (ISO UTC), when stated. */
  cancel_until: string | null;
  /** `late` once `expected_on` is past (Chile today) with nothing landed. */
  status: "pending" | "late";
}
