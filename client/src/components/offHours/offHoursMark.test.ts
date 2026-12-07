import { describe, expect, it } from "vitest";
import { formatNewYorkTradeTime } from "../../formatDateLabel";
import { offHoursForAccountIds } from "../../dashboardCardBreakdown";
import { offHoursPriceOf, offHoursPriceOfNavValue } from "./OffHoursMark";
import type { DashboardAccountRow } from "../../types";

describe("off-hours price decoration", () => {
  it("prints a trade's New York time, with its date when it is not New York's today", () => {
    const now = new Date("2026-12-08T01:30:00Z"); // 2026-12-07 20:30 New York
    expect(formatNewYorkTradeTime("2026-12-08T00:15:00Z", now)).toBe("19:15");
    expect(formatNewYorkTradeTime("2026-12-04T23:00:00Z", now)).toBe("2026-12-04 18:00");
  });

  it("reads a row's flags and a nav value's flags; an official price has none", () => {
    expect(offHoursPriceOf({ price_session: "post", price_traded_at: "2026-12-07T22:00:00Z" })).toEqual({
      session: "post",
      tradedAt: "2026-12-07T22:00:00Z",
    });
    expect(offHoursPriceOf({})).toBeNull();
    expect(offHoursPriceOfNavValue({ off_hours: false, off_hours_session: null, off_hours_traded_at: null })).toBeNull();
    expect(offHoursPriceOfNavValue({ off_hours: true, off_hours_session: "pre", off_hours_traded_at: null })).toEqual({
      session: "pre",
      tradedAt: null,
    });
  });

  it("a group line takes the latest off-hours trade among its accounts", () => {
    const row = (id: number, extra: Partial<DashboardAccountRow>) => ({ account_id: id, ...extra }) as DashboardAccountRow;
    const rows = new Map<number, DashboardAccountRow>([
      [1, row(1, { price_session: "post", price_traded_at: "2026-12-07T21:00:00Z" })],
      [2, row(2, { price_session: "overnight", price_traded_at: "2026-12-08T03:00:00Z" })],
      [3, row(3, {})],
    ]);
    expect(offHoursForAccountIds([1, 2, 3], rows)?.session).toBe("overnight");
    expect(offHoursForAccountIds([3], rows)).toBeNull();
  });
});
