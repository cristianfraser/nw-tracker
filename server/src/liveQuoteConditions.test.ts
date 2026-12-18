import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import {
  liveQuoteConditionKey,
  noteLiveQuoteFailure,
  noteLiveQuoteSuccess,
  resetLiveQuoteConditionMemory,
  sessionFailedThrough,
  settleLiveQuoteConditions,
} from "./liveQuoteConditions.js";

const H = 3_600_000;

describe("sessionFailedThrough", () => {
  const session = { label: "a session", openMs: 10 * H, closeMs: 16 * H };

  it("needs the streak to start before the session opens, a failure inside it, and the session closed", () => {
    expect(sessionFailedThrough({ sinceMs: 9 * H, failuresMs: [9 * H, 12 * H] }, [session], 17 * H)).toEqual(session);
    // Its first fetch failed (within the grace after the open): the whole session did.
    expect(sessionFailedThrough({ sinceMs: 10 * H + 5 * 60_000, failuresMs: [10 * H + 5 * 60_000] }, [session], 17 * H)).toEqual(session);
    // Started an hour after the open: part of the session may have worked.
    expect(sessionFailedThrough({ sinceMs: 11 * H, failuresMs: [11 * H, 15 * H] }, [session], 17 * H)).toBeNull();
    // Not closed yet.
    expect(sessionFailedThrough({ sinceMs: 9 * H, failuresMs: [9 * H, 12 * H] }, [session], 15 * H)).toBeNull();
    // No fetch at all during the session (the machine asleep): nothing says it failed.
    expect(sessionFailedThrough({ sinceMs: 9 * H, failuresMs: [9 * H, 17 * H] }, [session], 17 * H)).toBeNull();
  });
});

describe("live-quote conditions", () => {
  // SPY is on the NYSE; 2026-12-16 is a Wednesday, a session from 14:30Z to 21:00Z (EST).
  const SYMBOL = "SPY";
  const KEY = liveQuoteConditionKey(SYMBOL);
  const PAIR = "EUR_USD";
  const PAIR_KEY = liveQuoteConditionKey(PAIR);
  const at = (iso: string) => new Date(iso);

  function clear() {
    db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?)`).run(KEY, PAIR_KEY);
    resetLiveQuoteConditionMemory();
  }
  beforeEach(clear);
  afterEach(clear);

  function rows(key: string): { resolved_at: string | null }[] {
    return db.prepare(`SELECT resolved_at FROM app_messages WHERE condition_key = ? ORDER BY id`).all(key) as { resolved_at: string | null }[];
  }

  it("raises a held symbol whose fetches failed through its market's whole session, once, and the next fetch that works resolves it", () => {
    const watched = new Set([SYMBOL]);
    noteLiveQuoteFailure({ kind: "equity", symbol: SYMBOL }, at("2026-12-16T13:00:00Z"), "vitest: no quote");
    noteLiveQuoteFailure({ kind: "equity", symbol: SYMBOL }, at("2026-12-16T16:00:00Z"), "vitest: no quote");
    settleLiveQuoteConditions(at("2026-12-16T20:00:00Z"), watched);
    expect(rows(KEY)).toEqual([]);
    noteLiveQuoteFailure({ kind: "equity", symbol: SYMBOL }, at("2026-12-16T21:10:00Z"), "vitest: no quote");
    settleLiveQuoteConditions(at("2026-12-16T21:10:00Z"), watched);
    settleLiveQuoteConditions(at("2026-12-16T21:20:00Z"), watched);
    expect(rows(KEY)).toEqual([{ resolved_at: null }]);
    noteLiveQuoteSuccess({ kind: "equity", symbol: SYMBOL });
    expect(rows(KEY)).toEqual([{ resolved_at: expect.any(String) }]);
  });

  it("a success inside the session ends the streak: nothing is raised", () => {
    const watched = new Set([SYMBOL]);
    noteLiveQuoteFailure({ kind: "equity", symbol: SYMBOL }, at("2026-12-16T13:00:00Z"), "vitest: no quote");
    noteLiveQuoteSuccess({ kind: "equity", symbol: SYMBOL });
    noteLiveQuoteFailure({ kind: "equity", symbol: SYMBOL }, at("2026-12-16T16:00:00Z"), "vitest: no quote");
    settleLiveQuoteConditions(at("2026-12-16T21:30:00Z"), watched);
    expect(rows(KEY)).toEqual([]);
  });

  it("raises a live pair failing through its fx day, and resolves an open key once the pair is no longer watched", () => {
    // 2026-12-16 Chile is a Wednesday: its fx day runs from 01:00 Chile (04:00Z) to 17:05 New York (22:05Z).
    noteLiveQuoteFailure({ kind: "fx", pair: PAIR }, at("2026-12-16T03:30:00Z"), "vitest: no rate");
    noteLiveQuoteFailure({ kind: "fx", pair: PAIR }, at("2026-12-16T15:00:00Z"), "vitest: no rate");
    settleLiveQuoteConditions(at("2026-12-16T22:10:00Z"), new Set([PAIR]));
    expect(rows(PAIR_KEY)).toEqual([{ resolved_at: null }]);
    settleLiveQuoteConditions(at("2026-12-16T22:20:00Z"), new Set());
    expect(rows(PAIR_KEY)).toEqual([{ resolved_at: expect.any(String) }]);
  });
});
