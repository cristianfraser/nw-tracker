import { describe, expect, it } from "vitest";
import { ingestTaskRequestSchema, ingestTaskResultSchema } from "./tasks.js";

describe("task requests and results", () => {
  it("sends the bill settle's alarms switch only when given, so an absent one keeps the task's default", () => {
    expect(ingestTaskRequestSchema.parse({})).toEqual({ dry_run: false, recheck: false });
    expect(ingestTaskRequestSchema.parse({ alarms: false })).toEqual({ dry_run: false, recheck: false, alarms: false });
    expect(ingestTaskRequestSchema.safeParse({ alarms: "no" }).success).toBe(false);
  });

  it("carries what a settle task wrote, and leaves it out when it says nothing", () => {
    const base = { task: "utility_bills_settle", ok: true, report: [] };
    expect(ingestTaskResultSchema.parse({ ...base, inserted: 2 }).inserted).toBe(2);
    expect(ingestTaskResultSchema.parse(base).inserted).toBeUndefined();
    expect(ingestTaskResultSchema.safeParse({ ...base, inserted: -1 }).success).toBe(false);
  });
});
