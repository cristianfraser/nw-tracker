import { describe, expect, it } from "vitest";
import { errorsInLog } from "./logErrors.js";

describe("the errors in a log", () => {
  it("reads a stamped error with its stack, and counts equal ones once", () => {
    const one = (day: string, n: number) => `[${day} -- 10:00:00 (-3)] [runtime-error] GET /api/x: TypeError: bad row ${n}\nsecond line\n    at f (/a/server/src/x.ts:1:2)\n    at g (/a/server/src/y.ts:3:4)\n[${day} -- 10:00:01 (-3)] all fine\n`;
    const errors = errorsInLog(one("2096-01-01", 7) + one("2096-01-02", 8));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ class: "TypeError", code: null, message: "bad row 8\nsecond line", count: 2, python: false });
    expect(errors[0]?.last?.toISOString().slice(0, 10)).toBe("2096-01-02");
    expect(errors[0]?.stack?.split("\n")).toHaveLength(2);
  });

  it("reads the last frame of an error printed with its own fields after it", () => {
    const [error] = errorsInLog("Error: listen\n    at main (/a/server/src/index.ts:220:10) {\n  code: 'EADDRINUSE',\n}\n");
    expect(error?.stack).toBe("    at main (/a/server/src/index.ts:220:10)");
  });

  it("reads a code, an error without a stack, and a Python traceback, newest first", () => {
    const errors = errorsInLog(
      [
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'",
        "    at y (node:internal/z:1:1)",
        "ImapFlowError: refused",
        "[2096-01-01 09:00:00] === Transfer mails (output)",
        "[2096-01-01 09:00:00] FAILED: Command failed",
        "[2096-01-01 09:00:00] *** FAILED (1): Transfer mails",
        "[2096-01-01 10:00:00] a line of its own",
        "Traceback (most recent call last):",
        '  File "/a/ingest/python/p.py", line 10, in main',
        "    run()",
        '  File "/a/ingest/python/q.py", line 20, in run',
        "json.decoder.JSONDecodeError: Expecting value",
      ].join("\n")
    );
    expect(errors.map((e) => [e.class, e.code, e.message])).toEqual([
      ["JSONDecodeError", null, "Expecting value"],
      ["", null, "Command failed"],
      ["ImapFlowError", null, "refused"],
      ["Error", "ERR_MODULE_NOT_FOUND", "Cannot find package 'x'"],
    ]);
    expect(errors[0]?.python).toBe(true);
    expect(errors.map((e) => e.step)).toEqual([null, "Transfer mails", null, null]);
    expect(errors[2]?.stack).toBeNull();
  });
});
