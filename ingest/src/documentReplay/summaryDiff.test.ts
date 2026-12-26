import { expect, it } from "vitest";
import { summaryDiff } from "./summaryDiff.js";

it("lists the counts that differ, a missing one as zero, and not the run's own facts or a section one side lacks", () => {
  const a = { run: { minutes: 3 }, accounts: { checking: 1, dap: 1 }, tables: { movements: 200 }, failed_steps: { x: 1 } };
  const b = { run: { minutes: 9 }, accounts: { checking: 1 }, tables: { movements: 150, shipments: 2 } };
  expect(summaryDiff(a, b)).toEqual(["accounts › dap: 1 → 0 (-1, -100.0 %)", "tables › movements: 200 → 150 (-50, -25.0 %)", "tables › shipments: 0 → 2 (+2)"]);
  expect(summaryDiff(a, a)).toEqual([]);
});

it("compares an empty section as zeros", () => {
  expect(summaryDiff({ failed_steps: {} }, { failed_steps: { inbox: 2 } })).toEqual(["failed_steps › inbox: 0 → 2 (+2)"]);
});
