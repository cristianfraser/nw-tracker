import { describe, expect, it } from "vitest";
import { stallLine } from "./eventLoopStallLog.js";

describe("stallLine", () => {
  it("names the work that ended inside the stalled window, longest first", () => {
    // A probe due at 10 000 fired at 14 000: the loop was held 4 000 ms, from about 9 500 on.
    const line = stallLine(4_000, 14_000, [
      { what: "GET /api/before", endedAt: 9_000, ms: 50 },
      { what: "demo arrival", endedAt: 13_900, ms: 3_900 },
      { what: "GET /api/dashboard/page-bundle", endedAt: 13_950, ms: 120 },
    ]);
    expect(line).toBe("event-loop: held 4000 ms; ended in it: demo arrival 3900 ms, GET /api/dashboard/page-bundle 120 ms");
  });

  it("says so when nothing labelled ended in the window", () => {
    expect(stallLine(1_500, 5_000, [{ what: "GET /api/x", endedAt: 100, ms: 5 }])).toBe(
      "event-loop: held 1500 ms; ended in it: nothing labelled"
    );
  });
});
