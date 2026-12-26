import { describe, expect, it } from "vitest";
import { addCalendarMonths } from "nw-tracker-contracts";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { roundToCurrency } from "./displayUnits.js";
import { buildLiabilitiesGlance, foldUpcomingLoans, LIABILITIES_ROOT_SLUG } from "./liabilitiesGlance.js";
import { CREDIT_CARD_GROUP_SLUG } from "./navTreeModel.js";
import { listLiabilitiesTabAccountRows } from "./liabilityTabAccounts.js";
import { UPCOMING_PAYMENTS_HORIZON_MONTHS } from "./upcomingPayments.js";

/**
 * The Vitest person's Pasivos (two cards with cuotas, a rented flat): the page's figures are the
 * credit-card group page's, in the unit asked for.
 */
describe("liabilities glance", () => {
  it("folds a month's loan cuotas into one line from three on", () => {
    const loan = (account_id: number, amount: number, estimate = false) => ({ account_id, amount, estimate });
    expect(foldUpcomingLoans([loan(1, 100), loan(2, 200)], "clp")).toBeNull();
    expect(foldUpcomingLoans([loan(1, 100.4), loan(2, 200.4), loan(3, 300.4, true)], "clp")).toEqual({
      count: 3,
      amount: 601,
      estimate: true,
    });
    // A loan with two cuotas in the month counts once.
    expect(foldUpcomingLoans([loan(1, 10.25), loan(1, 10.25), loan(2, 5.5)], "usd")).toEqual({ count: 2, amount: 26, estimate: false });
    // A cuota of unknown amount leaves the line without one: never the sum of the others.
    expect(foldUpcomingLoans([{ ...loan(1, 0), amount: null }, loan(2, 200), loan(3, 300)], "clp")).toMatchObject({ count: 3, amount: null });
  });

  it("answers only for the Pasivos root", async () => {
    expect(await buildLiabilitiesGlance(CREDIT_CARD_GROUP_SLUG, "clp")).toBeNull();
  });

  it("totals the card group's lanes, its upcoming payments and the cards' financing cost", async () => {
    const today = chileCalendarTodayYmd();
    for (const unit of ["clp", "usd", "eur"] as const) {
      const lanes = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, unit);
      expect(lanes.unit).toBe(unit);
      expect(lanes.cards.length).toBeGreaterThan(0);
      const g = (await buildLiabilitiesGlance(LIABILITIES_ROOT_SLUG, unit))!;
      // The head reads the lanes' total row as it is: the two can never differ.
      const owed = lanes.total.owed_total;
      // The cards are everything owed: their share is whole (none when they owe nothing).
      expect(g.cards).toEqual({ slug: CREDIT_CARD_GROUP_SLUG, owed, share: owed > 0 ? 1 : 0, count: lanes.cards.length });
      expect(g.mortgage).toBeNull();
      expect(g.total).toBe(owed);

      // Every month inside the «Upcoming» horizon, an earlier one folded into this month.
      const first = today.slice(0, 7);
      const last = addCalendarMonths(first, UPCOMING_PAYMENTS_HORIZON_MONTHS - 1);
      const lanesInHorizon = lanes.upcoming_months.filter((m) => m.month <= last);
      expect(g.upcoming_months.map((m) => m.month)).toEqual(
        [...new Set(lanesInHorizon.map((m) => (m.month < first ? first : m.month)))].sort()
      );
      for (const m of g.upcoming_months) {
        expect(m.parts.every((p) => p.kind === "card" && p.bounds == null)).toBe(true);
        expect(m.loans_folded).toBeNull();
        // One part per card and month: its bill and its cuotas together.
        expect(new Set(m.parts.map((p) => p.account_id)).size).toBe(m.parts.length);
        expect(m.total).toBeCloseTo(m.parts.reduce((a, p) => a + p.amount!, 0), 2);
      }
      const lanesTotal = roundToCurrency(lanesInHorizon.reduce((a, m) => a + m.total, 0), unit);
      expect(roundToCurrency(g.upcoming_months.reduce((a, m) => a + m.total!, 0), unit)).toBe(lanesTotal);
      // Each card's part is the lanes' own month sum for that card in the unit (`by_card`).
      for (const lm of lanesInHorizon.filter((m) => m.month >= first)) {
        const gm = g.upcoming_months.find((m) => m.month === lm.month)!;
        if (lm.month === first && lanesInHorizon.some((m) => m.month < first)) continue;
        expect(gm.parts.map((p) => ({ account_id: p.account_id, amount: p.amount, estimate: p.estimate }))).toEqual(
          lm.by_card.map((b) => ({ account_id: b.account_id, amount: b.amount_in_unit, estimate: b.estimate }))
        );
      }

      const rows = listLiabilitiesTabAccountRows("credit_card").map((r) => buildDashboardAccountRow(r.account_id, unit)!);
      // The strip: each card's own dashboard row, summed over the cards that have the period.
      const sum = (pick: (r: (typeof rows)[number]) => number | null | undefined) => {
        const have = rows.map(pick).filter((v): v is number => v != null);
        return have.length === 0 ? null : roundToCurrency(have.reduce((a, v) => a + v, 0), unit);
      };
      expect(g.strip.month).toBe(sum((r) => r.delta_month));
      expect(g.strip.total).toBe(sum((r) => r.delta_total));
    }
  });
});
