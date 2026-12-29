import { expect, it } from "vitest";
import type { RacionalScrapedRow } from "./movements.js";
import { ROWS_ASKED_AGAIN_MAX, rowsAskedAgain } from "./steps.js";

const row = (day: string, api_type = "withdrawal"): RacionalScrapedRow => ({ title: "Retiro", amount: "$1.000", occurred_on: day, api_type });

it("asks again for whole days below the cursor, within the page and the bound", () => {
  const rows = [row("2097-03-20"), row("2097-03-12"), row("2097-03-12", "interest"), row("2097-03-10"), row("2097-03-01")];
  const again = (days: string[], olderPages = false, listed = rows) => rowsAskedAgain(listed, 1, new Set(days), olderPages).map((d) => [d.day, d.indexes]);
  expect(again(["2097-03-10", "2097-03-12", "2097-02-01"])).toEqual([["2097-03-12", [1, 2]], ["2097-03-10", [3]]]);
  // New rows are read anyway, and the page's oldest day may go on in the next page.
  expect(again(["2097-03-20", "2097-03-01"], true)).toEqual([]);
  expect(again(["2097-03-01"])).toEqual([["2097-03-01", [4]]]);
  const busy = [row("2097-03-20"), ...Array.from({ length: ROWS_ASKED_AGAIN_MAX + 1 }, () => row("2097-03-12")), row("2097-03-10")];
  expect(again(["2097-03-12", "2097-03-10"], false, busy).map(([day]) => day)).toEqual(["2097-03-10"]);
});
