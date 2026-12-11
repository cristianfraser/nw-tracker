import { describe, expect, it } from "vitest";
import { SiteRun, stageDetail, withTraceRef } from "./siteRun.js";

describe("withTraceRef", () => {
  it("appends the folder to the first line, once", () => {
    const once = withTraceRef("MetLife: no code page\nsecond line", "metlife-traces/2026-01-01T00-00-00");
    expect(once).toBe("MetLife: no code page (trace: metlife-traces/2026-01-01T00-00-00)\nsecond line");
    expect(withTraceRef(once, "metlife-traces/2026-01-01T00-00-00")).toBe(once);
  });

  it("leaves the message alone when traces are off", () => {
    expect(withTraceRef("failed", null)).toBe("failed");
  });
});

describe("stageDetail", () => {
  it("keeps the first line and masks long figures", () => {
    expect(stageDetail("saldo 1.234.567 and 90 s\nnext")).toBe("saldo «n» and 90 s");
    expect(stageDetail("x".repeat(500))).toHaveLength(160);
  });
});

describe("SiteRun without traces (Vitest)", () => {
  it("lists stages, names no folder and describes a failure unchanged", async () => {
    const run = new SiteRun("afc", "2026-01-01T00-00-00", ["secret"]);
    expect(run.ref).toBeNull();
    run.begin("login");
    await run.failOpenStage(new Error("boom 12345678"));
    expect(run.stages).toEqual([{ name: "login", ok: false, detail: "boom «n»" }]);
    expect(run.describe(new Error("boom")).message).toBe("boom");
    run.finish(false, new Error("boom"));
    run.finish(true);
  });
});
