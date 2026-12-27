import { describe, expect, it } from "vitest";
import type { BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { rowsWaiting } from "../brokers/mailsWaiting.js";
import { reviewBrokerImport } from "../brokers/brokerMailReview.js";
import type { BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { portfolioSharesNotices, unsizedPurchases } from "./portfolioShares.js";

const row = (over: Partial<BrokerNotificationPlanRow>): BrokerNotificationPlanRow =>
  ({ occurred_on: "2098-07-03", kind: "portfolio_fund", amount: 950_000, currency: "clp", legs: null, state: "manual", code: "portfolio_shares_unstated", detail: "states no shares", ...over }) as BrokerNotificationPlanRow;

describe("a portfolio's purchase without its shares", () => {
  it("is one notice that says by how much Racional CLP is wrong, and stays closed until another purchase", () => {
    expect(portfolioSharesNotices([])).toEqual([]);
    const [notice, ...rest] = portfolioSharesNotices([row({}), row({ occurred_on: "2098-08-03", amount: 50_000 })]);
    expect(rest).toEqual([]);
    expect(notice?.text).toMatch(/^Racional CLP reads \$1000000 too high/);
    expect(notice?.facts).toEqual(["2098-07-03 950000 CLP", "2098-08-03 50000 CLP"]);
  });

  it("is in that notice only, and keeps no mail poll importing", () => {
    const planned = [row({}), row({ state: "new", code: undefined })];
    expect(unsizedPurchases(planned)).toHaveLength(1);
    expect(rowsWaiting(planned)).toBe(0);
    const review = reviewBrokerImport({ planned, written: 0, incomplete: [], overdue_synthetic_retiros: [] } as unknown as BrokerNotificationsApplyDetails);
    expect([review.waiting, review.person]).toEqual([[], []]);
  });
});
