import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planSnapshotRetention } from "./dbSnapshotRetention.js";

const DAY_MS = 86_400_000;
const BASE_DAY = Date.UTC(2026, 0, 1);

const pad = (n: number, width: number): string => String(n).padStart(width, "0");
const ymdOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Same shape as a real snapshot file: `YYYYMMDD-HHMMSS-<label>.db`, whatever the label. */
const snapshotName = fc
  .record({
    dayOffset: fc.integer({ min: -420, max: 5 }),
    second: fc.integer({ min: 0, max: 86_399 }),
    label: fc.oneof(
      fc.constant("auto-daily"),
      fc.stringMatching(/^[0-9a-f]{8}$/).map((sha) => `before-deploy-${sha}`),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/)
    ),
  })
  .map(({ dayOffset, second, label }) => {
    const ymd = ymdOf(BASE_DAY + dayOffset * DAY_MS).replaceAll("-", "");
    const hms = `${pad(Math.floor(second / 3600), 2)}${pad(Math.floor(second / 60) % 60, 2)}${pad(second % 60, 2)}`;
    return `${ymd}-${hms}-${label}.db`;
  });

/** A file that is no snapshot: it must be left alone whatever else is in the folder. */
const strangerName = fc.oneof(
  fc.constant("notes.txt"),
  fc.stringMatching(/^[a-z]{1,8}\.db$/),
  fc.stringMatching(/^\.\d{8}-\d{6}-x\.db\.tmp$/)
);

/** Days around the edge of the daily window, where an off-by-one in the cutoff moves a file between groups. */
const edgeSnapshotName = (todayOffset: number, dailyDays: number): fc.Arbitrary<string> =>
  fc
    .tuple(fc.integer({ min: -3, max: 1 }), fc.integer({ min: 0, max: 86_399 }), fc.constantFrom("auto-daily", "before-deploy-0a0b0c0d"))
    .map(([shift, second, label]) => {
      const ymd = ymdOf(BASE_DAY + (todayOffset - dailyDays + 1 + shift) * DAY_MS).replaceAll("-", "");
      const hms = `${pad(Math.floor(second / 3600), 2)}${pad(Math.floor(second / 60) % 60, 2)}${pad(second % 60, 2)}`;
      return `${ymd}-${hms}-${label}.db`;
    });

const inputs = fc
  .record({
    stamped: fc.uniqueArray(snapshotName, { maxLength: 60 }),
    strangers: fc.uniqueArray(strangerName, { maxLength: 4 }),
    todayOffset: fc.integer({ min: -3, max: 3 }),
    dailyDays: fc.integer({ min: 1, max: 60 }),
    monthly: fc.boolean(),
  })
  .chain((i) =>
    fc.uniqueArray(edgeSnapshotName(i.todayOffset, i.dailyDays), { maxLength: 8 }).map((edge) => ({
      ...i,
      stamped: [...new Set([...i.stamped, ...edge])],
    }))
  );

type Input = { stamped: string[]; strangers: string[]; todayOffset: number; dailyDays: number; monthly: boolean };

function plan(i: Input, names = [...i.stamped, ...i.strangers]) {
  const today = ymdOf(BASE_DAY + i.todayOffset * DAY_MS);
  return { today, result: planSnapshotRetention(names, today, i.dailyDays, { monthly: i.monthly }) };
}

const dayOfName = (name: string): string => `${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)}`;

describe("planSnapshotRetention properties", () => {
  it("splits exactly the stamped names into keep and prune and ignores every other file", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const { result } = plan(i);
        expect([...result.keep, ...result.prune].sort()).toEqual([...i.stamped].sort());
        expect(result.keep.filter((n) => result.prune.includes(n))).toEqual([]);
        expect(result.keep).toEqual([...result.keep].sort());
        expect(result.prune).toEqual([...result.prune].sort());
      })
    );
  });

  it("keeps the newest of every day inside the window and of every month before it, and nothing else", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const { today, result } = plan(i);
        const cutoff = ymdOf(Date.parse(today) - (i.dailyDays - 1) * DAY_MS);
        const newest = new Map<string, string>();
        // The newest snapshot of the folder always stays, even when monthly is off and it is before the window.
        const last = [...i.stamped].sort().at(-1);
        if (last !== undefined) newest.set("newest", last);
        for (const name of i.stamped) {
          const day = dayOfName(name);
          if (day < cutoff && !i.monthly) continue;
          const group = day >= cutoff ? `day:${day}` : `month:${day.slice(0, 7)}`;
          const cur = newest.get(group);
          if (cur === undefined || name > cur) newest.set(group, name);
        }
        expect(result.keep).toEqual([...new Set(newest.values())].sort());
      })
    );
  });

  it("never drops the newest snapshot, whatever the options", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        if (i.stamped.length === 0) return;
        const { result } = plan(i);
        const newest = [...i.stamped].sort().at(-1);
        if (newest === undefined) throw new Error("unreachable: non-empty list");
        expect(result.keep).toContain(newest);
      })
    );
  });

  it("keeps at most one file per day in the window and per month before it", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const { today, result } = plan(i);
        const cutoff = ymdOf(Date.parse(today) - (i.dailyDays - 1) * DAY_MS);
        const newest = [...i.stamped].sort().at(-1);
        // Without monthly snapshots the newest file is the one kept outside the window.
        const outside = result.keep.filter((n) => dayOfName(n) < cutoff && (i.monthly || n !== newest));
        const groups = result.keep.map((n) => (dayOfName(n) >= cutoff ? dayOfName(n) : dayOfName(n).slice(0, 7)));
        if (i.monthly) expect(new Set(groups).size).toBe(groups.length);
        else expect(outside).toEqual([]);
      })
    );
  });

  it("is idempotent: planning the kept files again keeps them all and prunes nothing", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const { result } = plan(i);
        const again = plan(i, result.keep).result;
        expect(again.keep).toEqual(result.keep);
        expect(again.prune).toEqual([]);
      })
    );
  });

  it("does not depend on the order of the listing", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const names = [...i.stamped, ...i.strangers];
        const { result } = plan(i, names);
        expect(plan(i, [...names].reverse()).result).toEqual(result);
      })
    );
  });
});

describe("planSnapshotRetention properties, refusals", () => {
  it("refuses a window that is not a positive integer", () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer({ max: 0 }), fc.double({ noInteger: true, noNaN: true })), (days) => {
        expect(() => planSnapshotRetention([], "2026-06-01", days)).toThrow(/positive integer/);
      })
    );
  });
});
