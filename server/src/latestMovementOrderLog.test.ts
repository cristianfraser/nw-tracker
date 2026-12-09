import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import type { LatestKeyedRow } from "./latestMovements.js";
import {
  findOrderFlips,
  recordLatestMovementOrder,
  resetLatestMovementOrderLogForTest,
  type OrderSnapshotRow,
} from "./latestMovementOrderLog.js";

const TITLE_PREFIX = "Latest movements order changed";

function snapRow(key: string, over: Partial<OrderSnapshotRow> = {}): OrderSnapshotRow {
  return {
    arrival_key: `olog-test:${key}`,
    label: `expense 2026-12-01 ${key}`,
    row_on: "2026-12-01",
    stamped: 1,
    batch_at_ms: 1_000,
    stamp_at_ms: 1_000,
    stamp_seq: 1,
    happened_ms: 500,
    tie: 1000,
    ...over,
  };
}

/** A keyed row as the list builds it (an income row, the smallest wire shape the recorder reads). */
function keyed(key: string, happenedMs: number, batchAtMs = 1_000): LatestKeyedRow {
  return {
    row: {
      kind: "income",
      on: "2026-12-01",
      income: { key: `olog-test:${key}`, name: { kind: "text", text: key } },
      direction: "in",
      credit_kind: null,
      pays_debt: false,
      arrival_key: `olog-test:${key}`,
    } as unknown as LatestKeyedRow["row"],
    key: { stamped: true, batchAtMs, on: "2026-12-01", happenedMs, seq: 1 },
    tie: 1000,
    stampAtMs: batchAtMs,
  };
}

describe("findOrderFlips", () => {
  it("reports a swapped pair with the components that moved on each row", () => {
    const a = snapRow("a");
    const b = snapRow("b");
    const flips = findOrderFlips([a, b], [snapRow("b"), snapRow("a", { happened_ms: 400 })]);
    expect(flips).toHaveLength(1);
    expect(flips[0]!.above.prev.arrival_key).toBe(a.arrival_key);
    expect(flips[0]!.above.changed).toEqual(["happened_ms"]);
    expect(flips[0]!.below.changed).toEqual([]);
  });

  it("does not count a new row on top, a row that left, or an unchanged order", () => {
    const a = snapRow("a");
    const b = snapRow("b");
    expect(findOrderFlips([a, b], [snapRow("n"), a, b])).toEqual([]);
    expect(findOrderFlips([a, b, snapRow("c")], [a, b])).toEqual([]);
    expect(findOrderFlips([snapRow("c"), a, b], [a, b])).toEqual([]);
    expect(findOrderFlips([a, b], [a, b])).toEqual([]);
  });

  it("reports a flip where no input changed as such", () => {
    const flips = findOrderFlips([snapRow("a"), snapRow("b")], [snapRow("b"), snapRow("a")]);
    expect(flips).toHaveLength(1);
    expect(flips[0]!.above.changed).toEqual([]);
    expect(flips[0]!.below.changed).toEqual([]);
  });
});

describe("recordLatestMovementOrder", () => {
  const messageIdBefore = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  const notifications = () =>
    db.prepare(`SELECT title, body FROM app_messages WHERE id > ? AND title LIKE ?`).all(messageIdBefore, `${TITLE_PREFIX}%`) as {
      title: string;
      body: string;
    }[];
  const snapshotCount = () => (db.prepare(`SELECT COUNT(*) AS n FROM latest_movement_order_snapshots`).get() as { n: number }).n;
  const clean = () => {
    // The tables are the log's own bookkeeping: a snapshot another file's request left goes too.
    db.prepare(`DELETE FROM latest_movement_order_snapshots`).run();
    db.prepare(`DELETE FROM app_messages WHERE id > ? AND title LIKE ?`).run(messageIdBefore, `${TITLE_PREFIX}%`);
    resetLatestMovementOrderLogForTest();
  };

  // Off for every other test file (vitest.config.ts); `vitest.setup.ts` puts the env back after this one.
  beforeAll(() => {
    process.env.LATEST_MOVEMENTS_ORDER_LOG_ENABLED = "1";
  });
  beforeEach(clean);
  afterAll(clean);

  it("writes one snapshot for an unchanged order and none for the same order again", () => {
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    recordLatestMovementOrder("warm", [keyed("a", 900), keyed("b", 800)]);
    expect(snapshotCount()).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM latest_movement_order_snapshot_rows`).get() as { n: number }).n).toBe(2);
  });

  it("reads a shorter list that is the last snapshot's first rows as unchanged, and records a longer one", () => {
    recordLatestMovementOrder("warm", [keyed("a", 900), keyed("b", 800), keyed("c", 700)]);
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    expect(snapshotCount()).toBe(1);
    recordLatestMovementOrder("warm", [keyed("a", 900), keyed("b", 800), keyed("c", 700), keyed("d", 600)]);
    expect(snapshotCount()).toBe(2);
    expect(notifications()).toEqual([]);
  });

  it("does nothing while the flag is off", () => {
    process.env.LATEST_MOVEMENTS_ORDER_LOG_ENABLED = "0";
    try {
      recordLatestMovementOrder("request", [keyed("a", 900)]);
      expect(snapshotCount()).toBe(0);
    } finally {
      process.env.LATEST_MOVEMENTS_ORDER_LOG_ENABLED = "1";
    }
  });

  it("takes the first snapshot as a baseline without a notification", () => {
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    expect(notifications()).toEqual([]);
  });

  it("raises one notification naming both rows when two rows swap", () => {
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    recordLatestMovementOrder("warm", [keyed("b", 800), keyed("a", 700)]);
    const n = notifications();
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toBe(`${TITLE_PREFIX}: 1 pair(s)`);
    expect(n[0]!.body).toContain("«income 2026-12-01 a» was above «income 2026-12-01 b», now below.");
    expect(n[0]!.body).toContain("happened_ms: 1970-01-01T00:00:00.900Z -> 1970-01-01T00:00:00.700Z");
    expect(snapshotCount()).toBe(2);
  });

  it("remembers the last snapshot across a restart", () => {
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    resetLatestMovementOrderLogForTest();
    recordLatestMovementOrder("request", [keyed("a", 900), keyed("b", 800)]);
    expect(snapshotCount()).toBe(1);
    recordLatestMovementOrder("request", [keyed("b", 800), keyed("a", 900)]);
    expect(notifications()).toHaveLength(1);
  });

  it("prunes snapshots older than 7 days", () => {
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    db.prepare(`INSERT INTO latest_movement_order_snapshots (taken_at, source, app_commit, row_count) VALUES (?, 'warm', NULL, 0)`).run(old);
    recordLatestMovementOrder("request", [keyed("a", 900)]);
    expect(snapshotCount()).toBe(1);
  });
});
