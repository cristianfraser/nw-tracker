import { describe, expect, it } from "vitest";
import { waitingStatementNotices, waitingStatementReport } from "./statementsWaiting.js";

describe("facturaciones waiting for their card", () => {
  const TODAY = "2026-09-20";
  const of = (close: string) => ({ account: "000000001234", extracto: "7", close });

  it("say nothing until the card's statement is late, then are a notice while recent, then a gap one standing notice lists", () => {
    const waits = [of("2026-09-18"), of("2026-08-20"), of("2025-08-20")];
    expect(waitingStatementNotices(waits, TODAY).map((n) => n.subject)).toEqual(["1234-202608", "old-without-card"]);
    expect(waitingStatementNotices(waits, TODAY)[1]!.facts).toEqual(["statement of 2025-08-20, account ·1234"]);
    // Late from the 7th of the month after the close.
    expect(waitingStatementNotices([of("2026-08-20")], "2026-09-06")).toEqual([]);
    expect(waitingStatementNotices([of("2026-08-20")], "2026-09-07")).toHaveLength(1);
    expect(waitingStatementReport(waits, TODAY)).toEqual([expect.stringMatching(/^2 facturación\(es\) waiting/), expect.stringMatching(/^history gap: 1 old/)]);
  });
});
