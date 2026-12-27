import { describe, expect, it } from "vitest";
import { heldRowsNotices } from "./heldRows.js";

describe("heldRowsNotices", () => {
  it("is one notice that counts the rows and names each cause once, and none when nothing is held", () => {
    expect(heldRowsNotices([])).toEqual([]);
    const [notice, ...rest] = heldRowsNotices([
      { occurred_on: "2098-07-25", kind: "sell", ticker: "ZZFUND", reason: "no account holds ZZFUND" },
      { occurred_on: "2098-07-25", kind: "portfolio_cash_withdrawal", ticker: null, reason: "waits with the rest of its row: no account holds ZZFUND" },
    ]);
    expect(rest).toEqual([]);
    expect(notice?.subject).toBe("racional");
    // The rows, not the reason: a provider's error of the day must not raise a closed notice again.
    expect(notice?.facts).toEqual(["2098-07-25 portfolio_cash_withdrawal", "2098-07-25 sell ZZFUND"]);
    expect(notice?.text).toMatch(/^2 Racional movement\(s\) not booked/);
    expect(notice?.text.match(/no account holds ZZFUND/g)).toHaveLength(1);
  });
});
