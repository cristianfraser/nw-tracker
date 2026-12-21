import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { nextMismatchStreak, settleStoredStreak } from "./differenceStreak.js";

describe("nextMismatchStreak", () => {
  it("counts reads in a row with the same difference, and restarts on another", () => {
    expect(nextMismatchStreak(0, { status: "mismatch", diff: 5, streak: 3 })).toBe(0);
    expect(nextMismatchStreak(5, null)).toBe(1);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 5, streak: 1 })).toBe(2);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 4, streak: 1 })).toBe(1);
    expect(nextMismatchStreak(5, { status: "ok", diff: 0, streak: 0 })).toBe(1);
    // A tolerance on the sameness: a difference that drifts within it continues the streak.
    const near = (a: number, b: number) => Math.abs(a - b) <= 0.01 * Math.abs(b);
    expect(nextMismatchStreak(100.5, { status: "mismatch", diff: 100, streak: 1 }, near)).toBe(2);
    expect(nextMismatchStreak(102, { status: "mismatch", diff: 100, streak: 1 }, near)).toBe(1);
  });
});

describe("settleStoredStreak", () => {
  const KEY = "series-identity:vitest";
  const settle = (signature: string, countedOn?: string) => settleStoredStreak(KEY, signature, () => ({ title: "vitest", body: signature }), countedOn);
  const open = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(KEY) as { n: number }).n;
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
    db.prepare(`DELETE FROM identity_check_streaks WHERE condition_key = ?`).run(KEY);
  });

  it("notifies a standing difference once, on its second check, and resolves it on agreement", () => {
    expect([settle("a"), settle("a"), settle("a"), settle("a")].map((r) => r.notified)).toEqual([false, true, false, false]);
    expect(open()).toBe(1);
    expect(settle("").resolved).toBe(1);
    expect(settle("a")).toMatchObject({ streak: 1, notified: false });
  });

  it("starts again on another difference", () => {
    settle("a");
    expect(settle("b")).toMatchObject({ streak: 1, notified: false });
  });

  it("continues the streak a former process stored", () => {
    db.prepare(`INSERT INTO identity_check_streaks (condition_key, signature, streak, counted_on) VALUES (?, 'a', 1, '2098-01-01')`).run(KEY);
    expect(settle("a", "2098-01-02")).toMatchObject({ streak: 2, notified: true });
  });

  it("counts a Chile day once, however often it is checked", () => {
    settle("a", "2098-01-01");
    expect(settle("a", "2098-01-01")).toMatchObject({ streak: 1, notified: false });
    expect(settle("a", "2098-01-02").notified).toBe(true);
    // A restart later that day checks again: no second notification.
    expect(settle("a", "2098-01-02").notified).toBe(false);
    expect(open()).toBe(1);
  });
});
