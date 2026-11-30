import { describe, expect, it } from "vitest";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { groupDailySeriesResponse } from "./groupDailySeriesResponse.js";
import { groupValuationTsResponse } from "./groupPagePayloads.js";
import { linkedCardsOwedInUnit, nodeNetsLinkedCards } from "./nodeValue.js";
import { listReferenceGroupsForChartHost } from "./portfolioGroupReference.js";

/**
 * The Pasivos coverage chart's amount view on the Vitest person: the reference lines hold cash
 * before the linked-card netting (`link_gross`), the debt buckets add up to the total owed, and
 * the monthly and daily payloads agree.
 */
describe("liabilities coverage amounts", () => {
  const DAYS = 120;
  const today = chileCalendarTodayYmd();

  for (const unit of ["clp", "usd"] as const) {
    it(`${unit}: «Disponible» is its sources before the card netting, at both grains`, () => {
      const daily = groupDailySeriesResponse("liabilities", unit, DAYS, false)!;
      const amounts = daily.reference_coverage_amounts!;
      expect(amounts.debts.length).toBeGreaterThan(0);
      const last = amounts.dates.length - 1;
      expect(amounts.dates[last]).toBe(today);
      // The buckets are the total, to the float.
      const parts = amounts.debts.reduce((s, b) => s + (b.values[last] ?? 0), 0);
      expect(parts).toBeCloseTo(amounts.owed[last]!, 6);

      // Each line = Σ weight × its sources' daily totals, a netting source with the cards put back.
      const owedByCards = linkedCardsOwedInUnit(today, unit);
      for (const def of listReferenceGroupsForChartHost("liabilities")) {
        let expected = 0;
        for (const link of def.links) {
          expect(link.gross).toBe(true);
          const source = groupDailySeriesResponse(link.source_slug, unit, DAYS, false)!;
          const netted = source.points[source.points.length - 1]!.value!;
          const nets = nodeNetsLinkedCards(link.source_slug);
          expected += link.weight * (netted + (nets ? owedByCards : 0));
        }
        const line = amounts.references.find((r) => r.dataKey === def.dataKey)!;
        expect(line.values[last]).toBeCloseTo(expected, 4);
      }

      // The monthly payload's amounts on every date both grains hold, today's live point included.
      const monthly = (groupValuationTsResponse("liabilities", unit) as { reference_coverage_amounts?: typeof amounts })
        .reference_coverage_amounts!;
      const shared = monthly.dates.filter((d) => amounts.dates.includes(d));
      expect(shared).toContain(today);
      expect(shared.length).toBeGreaterThan(1);
      for (const d of shared) {
        const mi = monthly.dates.indexOf(d);
        const di = amounts.dates.indexOf(d);
        expect(monthly.owed[mi]).toBeCloseTo(amounts.owed[di]!, 4);
        monthly.references.forEach((ref, r) => expect(ref.values[mi]).toBeCloseTo(amounts.references[r]!.values[di]!, 4));
        monthly.debts.forEach((b, r) => expect(b.values[mi] ?? 0).toBeCloseTo(amounts.debts[r]!.values[di] ?? 0, 4));
      }
    });
  }
});
