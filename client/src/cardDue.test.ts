import { describe, expect, it } from "vitest";
import { cardDueNote } from "./cardDue";

const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${String(opts.n)}` : key);
const due = (due_iso: string, days_until: number, overdue = false) => ({ due_iso, days_until, overdue });

describe("credit-card due note", () => {
  it("the earliest payment's distance, then up to three days of the month", () => {
    expect(cardDueNote([due("2027-01-02", 14), due("2027-01-08", 20), due("2027-01-09", 21), due("2027-01-22", 34)], t)).toEqual({
      text: "dashboard.cardDue.inDays:14 · 2 / 8 / 9",
      overdue: false,
    });
  });

  it("today, one day and overdue", () => {
    expect(cardDueNote([due("2026-12-19", 0)], t)?.text).toBe("dashboard.cardDue.today · 19");
    expect(cardDueNote([due("2026-12-20", 1)], t)?.text).toBe("dashboard.cardDue.inOneDay · 20");
    expect(cardDueNote([due("2026-12-16", -3, true), due("2026-12-22", 3)], t)).toEqual({
      text: "dashboard.cardDue.overdueDays:3 · 16 / 22",
      overdue: true,
    });
  });

  it("nothing owed, no note", () => {
    expect(cardDueNote([], t)).toBeNull();
    expect(cardDueNote(undefined, t)).toBeNull();
  });
});
