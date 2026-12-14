import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { syncExpenseLinksInPieces, syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync, requestExpenseLinkSync, withExpenseLinkSyncInPieces } from "./expenseLinkSync.js";
import { snapshotTables } from "./test/snapshotTables.js";

const BIG_GROUP_SLUG = "test-link-sync-in-pieces";

const linkRows = () =>
  db
    .prepare(`SELECT * FROM flow_links ORDER BY flow_id, portion, piece_seq, kind, counterpart_flow_id, counterpart_entry_id, financing_link_id`)
    .all()
    .map((r) => ({ ...(r as Record<string, unknown>), created_at: null }));

describe("withExpenseLinkSyncInPieces", () => {
  afterAll(() => {
    registerExpenseLinkSync(() => undefined);
  });

  it("folds the body's asks into one sync built in pieces, after the body, never the one-go sync", async () => {
    const calls: string[] = [];
    registerExpenseLinkSync(
      () => calls.push("now"),
      async (between) => {
        calls.push("pieces");
        await between();
      }
    );
    let yields = 0;
    const result = await withExpenseLinkSyncInPieces(
      () => {
        requestExpenseLinkSync();
        requestExpenseLinkSync();
        calls.push("body");
        return 7;
      },
      async () => {
        yields += 1;
      }
    );
    expect(result).toBe(7);
    expect(calls).toEqual(["body", "pieces"]);
    // One yield between the write and the sync, one inside it.
    expect(yields).toBe(2);
  });

  it("runs no sync when the body asked for none", async () => {
    const calls: string[] = [];
    registerExpenseLinkSync(
      () => calls.push("now"),
      async () => {
        calls.push("pieces");
      }
    );
    await withExpenseLinkSyncInPieces(() => calls.push("body"), async () => undefined);
    expect(calls).toEqual(["body"]);
  });
});

describe("syncExpenseLinksInPieces on the Vitest person", () => {
  const restore = snapshotTables(["flow_links", "cc_expense_line_categories"]);

  afterAll(() => {
    db.prepare(`DELETE FROM cc_expense_big_groups WHERE slug = ?`).run(BIG_GROUP_SLUG);
    restore();
  });

  it("writes the links the one-go sync writes, building again when a logged table was written in a gap", async () => {
    syncExpenseLinksNow();
    const expected = linkRows();

    let gaps = 0;
    await syncExpenseLinksInPieces(async () => {
      gaps += 1;
      // A write of a logged table in the first gap: the lines built so far may be stale.
      if (gaps === 1) db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES (?, 'test')`).run(BIG_GROUP_SLUG);
    });
    const piecesPerBuild = gaps / 2;
    expect(Number.isInteger(piecesPerBuild)).toBe(true);
    expect(piecesPerBuild).toBeGreaterThan(1);
    expect(linkRows()).toEqual(expected);
  });
});
