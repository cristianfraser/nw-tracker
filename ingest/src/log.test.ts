import { afterEach, describe, expect, it, vi } from "vitest";
import { log, logStamp } from "./log.js";

describe("log lines", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("stamps a step's line as the runner stamps its own: ISO date and local time", () => {
    vi.useFakeTimers({ now: new Date(2030, 2, 5, 9, 7, 3) });
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    log("at https://bank.example.test/v1/11111111-1?k=1");
    expect(logStamp()).toBe("[2030-03-05 09:07:03]");
    expect(write).toHaveBeenCalledWith("[2030-03-05 09:07:03] at https://bank.example.test/v1/«id»\n");
  });
});
