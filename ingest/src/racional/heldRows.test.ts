import { describe, expect, it } from "vitest";
import { heldRowsNotices } from "./heldRows.js";

describe("heldRowsNotices", () => {
  it("is one notice that counts the rows and names each cause once, and none when nothing is held", () => {
    expect(heldRowsNotices([])).toEqual([]);
    const [notice, ...rest] = heldRowsNotices([
      { occurred_on: "2098-10-20", kind: "sell", ticker: "ZZFUND", reason: "no account holds ZZFUND" },
      { occurred_on: "2098-10-20", kind: "portfolio_cash_withdrawal", ticker: null, reason: "waits with the rest of its row: no account holds ZZFUND" },
    ]);
    expect(rest).toEqual([]);
    expect(notice?.subject).toBe("racional");
    expect(notice?.text).toMatch(/^2 Racional movement\(s\) not booked/);
    expect(notice?.text.match(/no account holds ZZFUND/g)).toHaveLength(1);
  });
});
