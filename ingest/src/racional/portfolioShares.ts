import { INGEST_RUN_STEP_LINE_MAX, type BrokerNotificationPlanRow } from "nw-tracker-contracts";

/** The funds of a managed portfolio's purchase the server left unbooked, since the mail states no shares. */
export function unsizedPurchases(planned: readonly BrokerNotificationPlanRow[]): BrokerNotificationPlanRow[] {
  return planned.filter((r) => r.state === "manual" && r.code === "portfolio_shares_unstated");
}

/**
 * The one notice of those purchases, or none. It names the figure that is wrong meanwhile. A portfolio may be
 * held for years, so it states its facts: closed by hand, it comes back only with another purchase.
 */
export function portfolioSharesNotices(rows: readonly BrokerNotificationPlanRow[]): { subject: string; text: string; facts?: string[] }[] {
  if (rows.length === 0) return [];
  const facts = [...new Set(rows.map((r) => `${r.occurred_on} ${r.amount} ${r.currency.toUpperCase()}`))].sort();
  const total = rows.reduce((sum, r) => sum + r.amount, 0);
  const text =
    `Racional CLP reads $${total} too high: that money went into a managed portfolio's fund, and the purchase is not booked. ` +
    `The fund's value and gain are in no figure. ${[...new Set(rows.map((r) => r.detail))].join("; ")}. Purchases: ${facts.join("; ")}.`;
  return [{ subject: "racional", text: text.slice(0, INGEST_RUN_STEP_LINE_MAX), facts }];
}
