import { afterAll, describe, expect, it } from "vitest";
import { ensureCacheFresh } from "./cacheRegistry.js";
import { db } from "./db.js";
import { liveQuoteMovesSince } from "./liveQuotesStamp.js";

/**
 * Data writes reach open tabs through the live-quotes stamp: applying the change log publishes a
 * `data` move, so the client's stamp poll refetches after an import another connection wrote.
 * A synthetic outside party is the logged write (every write of that table is logged).
 */

const NAME = "vitest-data-stamp";

/**
 * Applies whatever the fork's earlier files left in the change log (a check inside the same
 * microtask stretch may skip), then returns a mark every later move is after.
 */
async function settledMark(): Promise<string> {
  ensureCacheFresh();
  await new Promise((r) => setTimeout(r, 2));
  ensureCacheFresh();
  const mark = new Date().toISOString();
  // The stamp reports moves strictly after a mark: a move in the same millisecond would be lost.
  await new Promise((r) => setTimeout(r, 2));
  return mark;
}

afterAll(() => {
  db.prepare(`DELETE FROM outside_parties WHERE name_key = ?`).run(NAME);
  ensureCacheFresh();
});

describe("data writes on the live-quotes stamp", () => {
  it("announces a logged write once the change log is applied", async () => {
    const since = await settledMark();
    db.prepare(`INSERT INTO outside_parties (kind, name, name_key, source) VALUES ('other', ?, ?, 'manual')`).run(NAME, NAME);
    ensureCacheFresh();
    expect(liveQuoteMovesSince(since)?.data).toBe(true);
  });
});
