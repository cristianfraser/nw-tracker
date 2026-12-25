import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { historyWindows, takeHistorySince, type DayRange } from "./history.js";
import type { MetlifeApiCall } from "./statement.js";

const LISTED: DayRange = { from: "2030-10-01", to: "2031-04-01" };
const answer = (range: DayRange, status = 200): MetlifeApiCall => ({
  url: "https://latam.apis.metlife.com/external/pip/channel/v1/tenants/api/payments/history",
  status, requestBody: { dateRange: range }, responseBody: null, receivedAt: "2031-04-01T12:00:00.000Z",
});

/** «Mis dividendos históricos»: setting either field makes the page ask for the range both then show. */
function portal(statusOf: (range: DayRange) => number = () => 200) {
  const heard = [answer(LISTED)];
  let shown = LISTED;
  const field = (selector: string) => ({
    first: () => ({
      isVisible: () => Promise.resolve(/name="Fecha (inicio|hasta)"/.test(selector)),
      fill: (typed: string) => {
        const day = typed.split("/").reverse().join("-");
        shown = selector.includes("inicio") ? { ...shown, from: day } : { ...shown, to: day };
        heard.push(answer(shown, statusOf(shown)));
        return Promise.resolve();
      },
    }),
  });
  const page = { viewportSize: () => ({ width: 1440, height: 900 }), frames: () => [{ locator: field }], waitForTimeout: () => Promise.resolve(), screenshot: () => Promise.reject(new Error("no window")) };
  return { heard, page: page as unknown as Page };
}
const ranges = (calls: readonly MetlifeApiCall[]) => calls.map((c) => (c.requestBody as { dateRange: DayRange }).dateRange);

describe("historyWindows", () => {
  it("asks for nothing when the page already lists every day since", () => {
    expect(historyWindows("2030-10-01", LISTED)).toEqual([]);
    expect(historyWindows("2031-03-11", LISTED)).toEqual([]);
  });

  it("covers every day since, newest first, each window short enough for one answer", () => {
    expect(historyWindows("2029-05-20", LISTED)).toEqual([{ from: "2029-05-20", to: "2031-04-01" }]);
    expect(historyWindows("2024-01-15", LISTED)).toEqual([
      { from: "2028-04-01", to: "2031-04-01" },
      { from: "2025-04-01", to: "2028-03-31" },
      { from: "2024-01-15", to: "2025-03-31" },
    ]);
  });
});

describe("takeHistorySince", () => {
  it("keeps the page's own answer and one per window, never the wider one passed on the way", async () => {
    const { page, heard } = portal();
    const kept = await takeHistorySince(page, heard, heard[0]!, "2025-08-01");
    expect(ranges(kept)).toEqual([LISTED, { from: "2028-04-01", to: "2031-04-01" }, { from: "2025-08-01", to: "2028-03-31" }]);
    expect(ranges(heard)).toContainEqual({ from: "2025-08-01", to: "2031-04-01" });
  });

  it("touches nothing when nothing older is missing", async () => {
    const { page, heard } = portal();
    expect(await takeHistorySince(page, heard, heard[0]!, "2031-03-11")).toEqual([answer(LISTED)]);
    expect(heard).toHaveLength(1);
  });

  it("fails when the portal refuses a range", async () => {
    const { page, heard } = portal((r) => (r.from < "2030-01-01" ? 503 : 200));
    await expect(takeHistorySince(page, heard, heard[0]!, "2029-05-20")).rejects.toThrow(/answered 503 for 2029-05-20 to 2031-04-01/);
  });
});
