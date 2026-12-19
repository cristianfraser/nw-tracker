import { describe, expect, it } from "vitest";
import { loadOnceMore } from "./navigation.js";

describe("loadOnceMore", () => {
  const timeout = (): Error => Object.assign(new Error("page.goto: Timeout 45000ms exceeded."), { name: "TimeoutError" });

  it("loads once more after a timeout, and succeeds when the second load does", async () => {
    let calls = 0;
    await loadOnceMore("Site", async () => {
      calls += 1;
      if (calls === 1) throw timeout();
    });
    expect(calls).toBe(2);
  });

  it("answers with the second load's result", async () => {
    let calls = 0;
    const result = await loadOnceMore("Site", async () => {
      calls += 1;
      if (calls === 1) throw timeout();
      return "second";
    });
    expect(result).toBe("second");
  });

  it("fails with the second timeout, never trying a third time", async () => {
    let calls = 0;
    await expect(
      loadOnceMore("Site", async () => {
        calls += 1;
        throw timeout();
      }),
    ).rejects.toThrow("Timeout 45000ms");
    expect(calls).toBe(2);
  });

  it("does not retry an error that is not a timeout", async () => {
    let calls = 0;
    await expect(
      loadOnceMore("Site", async () => {
        calls += 1;
        throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED");
      }),
    ).rejects.toThrow("ERR_NAME_NOT_RESOLVED");
    expect(calls).toBe(1);
  });
});
