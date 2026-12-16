import { describe, expect, it } from "vitest";
import { compareLatestRowOrderKeys, type LatestRowOrderKey } from "./latestMovementOrder.js";

describe("compareLatestRowOrderKeys", () => {
  it("orders stamped rows by first seen, then write order, then the unstamped ones by day", () => {
    const keys: LatestRowOrderKey[] = [
      { stamped: false, on: "2026-01-14" },
      { stamped: true, atMs: 100, seq: 1 },
      { stamped: false, on: "2026-01-15" },
      { stamped: true, atMs: 200, seq: 2 },
      { stamped: true, atMs: 100, seq: 3 },
    ];
    expect([...keys].sort(compareLatestRowOrderKeys)).toEqual([
      { stamped: true, atMs: 200, seq: 2 },
      { stamped: true, atMs: 100, seq: 3 },
      { stamped: true, atMs: 100, seq: 1 },
      { stamped: false, on: "2026-01-15" },
      { stamped: false, on: "2026-01-14" },
    ]);
  });
});
