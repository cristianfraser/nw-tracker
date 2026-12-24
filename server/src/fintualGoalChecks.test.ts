import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { fintualGoalConditionKey, judgeableFintualGoalFigures, recordFintualGoalChecks } from "./fintualGoalChecks.js";
import { fintualGoals } from "./fintualGoals.js";
import type { FintualGoalNavResolution } from "./fintualRealAssetNav.js";

/**
 * Synthetic resolutions of one tracked goal (its certificado account found, else created), judged
 * on far-future days so no real read collides; the test removes only its own rows.
 */
const GOAL = fintualGoals()[0]!;
const NAME = "vitest goal";
const DAYS = ["2097-06-01", "2097-06-02", "2097-06-03", "2097-06-04"];

let accountId = 0;
let created = false;

function resolution(over: Partial<FintualGoalNavResolution> & { pendingPayout?: number } = {}): FintualGoalNavResolution {
  const { pendingPayout = 0, ...rest } = over;
  return {
    row: { id: GOAL.goalId, name: NAME, navClp: 1_000_000 + pendingPayout, matchedNotes: null },
    goalsApiNavClp: 1_000_000 + pendingPayout,
    sharesValuationClp: 1_000_000,
    appliedNavClp: 1_000_000,
    units: 500,
    fintualShares: 500,
    fundPriceClp: 2000,
    pending: { fulfillmentDepositsClp: 0, fulfillmentWithdrawalsClp: 0, paymentWithdrawalsClp: pendingPayout },
    mismatch: false,
    closureLagsPublish: false,
    ...rest,
  };
}

const openCount = (check: "shares" | "nav") =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`)
      .get(fintualGoalConditionKey(check, accountId)) as { n: number }
  ).n;

const sharesVerdict = (rs: FintualGoalNavResolution[], day: string) =>
  recordFintualGoalChecks(rs, day).find((v) => v.check === "shares");

beforeAll(() => {
  const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(GOAL.importKey) as { id: number } | undefined;
  if (existing) {
    accountId = existing.id;
    return;
  }
  const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
  accountId = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
      .run(group.id, NAME, GOAL.importKey).lastInsertRowid
  );
  created = true;
});

afterEach(() => {
  db.prepare(`DELETE FROM fintual_goal_reads WHERE account_id = ? AND read_ymd LIKE '2097-%'`).run(accountId);
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?) AND body LIKE ?`).run(
    fintualGoalConditionKey("shares", accountId),
    fintualGoalConditionKey("nav", accountId),
    `%${NAME}%`
  );
});

afterAll(() => {
  if (created) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
});

describe("Fintual goal checks", () => {
  it("judges nothing while the closure day lags, before the accrued balance, and the shares not while cash is in transit", () => {
    expect(judgeableFintualGoalFigures(resolution({ closureLagsPublish: true }))).toEqual([]);
    expect(judgeableFintualGoalFigures(resolution({ pending: null, sharesValuationClp: null }))).toEqual([]);
    expect(judgeableFintualGoalFigures(resolution({ pendingPayout: 50_000, units: 525 })).map((f) => f.check)).toEqual(["nav"]);
  });

  it("a shares difference notifies on its second Chile day, never twice in one day, and a day that agrees resolves it", () => {
    const off = [resolution({ units: 501 })];
    expect(sharesVerdict(off, DAYS[0]!)).toMatchObject({ status: "mismatch", diff: 1, streak: 1, notified: false });
    // A later poll of the same day replaces the day's row: still day one.
    expect(sharesVerdict(off, DAYS[0]!)).toMatchObject({ streak: 1, notified: false });
    expect(sharesVerdict(off, DAYS[1]!)).toMatchObject({ streak: 2, notified: true });
    expect(openCount("shares")).toBe(1);
    expect(sharesVerdict(off, DAYS[1]!)).toMatchObject({ streak: 2, notified: false });
    expect(openCount("shares")).toBe(1);
    expect(sharesVerdict([resolution()], DAYS[2]!)).toMatchObject({ status: "ok", streak: 0, resolved: 1 });
    expect(openCount("shares")).toBe(0);
  });

  it("a day with cash in transit leaves the shares streak where it was", () => {
    const off = [resolution({ units: 501 })];
    sharesVerdict(off, DAYS[0]!);
    expect(sharesVerdict([resolution({ units: 501, pendingPayout: 2000 })], DAYS[1]!)).toBeUndefined();
    expect(sharesVerdict(off, DAYS[2]!)).toMatchObject({ streak: 2, notified: true });
  });

  it("a changing difference restarts the streak; an empty ledger reads as no cuotas", () => {
    expect(sharesVerdict([resolution({ units: 501 })], DAYS[0]!)).toMatchObject({ streak: 1 });
    expect(sharesVerdict([resolution({ units: 503 })], DAYS[1]!)).toMatchObject({ streak: 1, notified: false });
    expect(sharesVerdict([resolution({ units: null })], DAYS[2]!)).toMatchObject({ app: 0, diff: -500, streak: 1 });
  });

  it("the NAV identity is its own verdict: the goals API against shares plus cash in transit", () => {
    const broken = [resolution({ goalsApiNavClp: 1_000_500 })];
    const first = recordFintualGoalChecks(broken, DAYS[0]!).find((v) => v.check === "nav");
    expect(first).toMatchObject({ status: "mismatch", diff: 500, streak: 1 });
    expect(recordFintualGoalChecks(broken, DAYS[1]!).find((v) => v.check === "nav")).toMatchObject({ streak: 2, notified: true });
    expect(openCount("nav")).toBe(1);
    expect(openCount("shares")).toBe(0);
    // A payout in transit counts: the goals API still holds it.
    expect(recordFintualGoalChecks([resolution({ pendingPayout: 70_000 })], DAYS[2]!).find((v) => v.check === "nav")).toMatchObject({
      status: "ok",
      resolved: 1,
    });
  });
});
