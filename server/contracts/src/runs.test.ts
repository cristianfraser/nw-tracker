import { describe, expect, it } from "vitest";
import { INGEST_RUN_STEP_NOTICES_MAX, ingestRunCompletionSchema, ingestRunRequestSchema, ingestRunStepSchema } from "./runs.js";

describe("ingestRunStepSchema notices", () => {
  it("accepts a step without notices (an older feeder) and one with them, passed or failed", () => {
    expect(ingestRunStepSchema.safeParse({ label: "inbox pipeline", ok: true, seconds: 3 }).success).toBe(true);
    expect(ingestRunStepSchema.safeParse({ label: "inbox pipeline", ok: true, seconds: 3, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }).success).toBe(true);
    expect(
      ingestRunStepSchema.safeParse({ label: "inbox pipeline", ok: false, seconds: 3, problems: ["x"], notices: ["Not fetched: A.pdf is over the 25 MB bound"] }).success
    ).toBe(true);
  });

  it("refuses an empty notice, an overlong one and more than the bound", () => {
    const step = (notices: unknown) => ingestRunStepSchema.safeParse({ label: "inbox pipeline", ok: true, seconds: 3, notices }).success;
    expect(step([""])).toBe(false);
    expect(step(["x".repeat(1001)])).toBe(false);
    expect(step(Array.from({ length: INGEST_RUN_STEP_NOTICES_MAX + 1 }, (_, i) => `n${i}`))).toBe(false);
    expect(step("Not fetched: A.pdf is over the 25 MB bound")).toBe(false);
  });

  it("carries the notices through a run report", () => {
    const report = ingestRunCompletionSchema.parse({
      started_at: "2026-11-27T01:00:00Z",
      finished_at: "2026-11-27T01:10:00Z",
      exit_code: 0,
      steps: [{ label: "inbox pipeline", ok: true, seconds: 3, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }],
      dry_run: false,
      activity: false,
      santander: null,
      santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false },
    });
    expect(report.steps?.[0]?.notices).toEqual(["Not fetched: A.pdf is over the 25 MB bound"]);
  });
});

describe("ingestRunStepSchema timed_out", () => {
  it("accepts a step without it (an older feeder) and a timed-out one, refuses false", () => {
    expect(ingestRunStepSchema.safeParse({ label: "fetch Santander", ok: false, seconds: 600 }).success).toBe(true);
    expect(
      ingestRunStepSchema.safeParse({ label: "fetch Santander", ok: false, seconds: 600, problems: ["timed out after 10 min"], timed_out: true }).success
    ).toBe(true);
    expect(ingestRunStepSchema.safeParse({ label: "fetch Santander", ok: false, seconds: 600, timed_out: false }).success).toBe(false);
  });
});

describe("ingestRunRequestSchema manual", () => {
  const base = { run_id: 1, kind: "hourly", reason: "slot", santander_fetch: null };

  it("accepts a request without it (a scheduled run) and with true, refuses false", () => {
    expect(ingestRunRequestSchema.parse(base).manual).toBeUndefined();
    expect(ingestRunRequestSchema.parse({ ...base, manual: true }).manual).toBe(true);
    expect(ingestRunRequestSchema.safeParse({ ...base, manual: false }).success).toBe(false);
  });
});

describe("ingestRunRequestSchema santander_promos", () => {
  const base = { run_id: 1, kind: "hourly", reason: "slot", santander_fetch: null };

  it("reads an absent field as no read, and keeps a read or a skip on an hourly only, never both", () => {
    expect(ingestRunRequestSchema.parse(base).santander_promos_fetch).toBeNull();
    expect(ingestRunRequestSchema.safeParse({ ...base, santander_promos_fetch: { reason: "first read today" } }).success).toBe(true);
    expect(ingestRunRequestSchema.safeParse({ ...base, santander_promos_skip: "read today at 07:31" }).success).toBe(true);
    expect(ingestRunRequestSchema.safeParse({ ...base, santander_promos_fetch: { reason: "r" }, santander_promos_skip: "s" }).success).toBe(false);
    expect(ingestRunRequestSchema.safeParse({ ...base, kind: "nightly", santander_promos_fetch: { reason: "r" } }).success).toBe(false);
    expect(ingestRunRequestSchema.safeParse({ ...base, kind: "nightly", santander_promos_skip: "s" }).success).toBe(false);
    expect(ingestRunRequestSchema.safeParse({ ...base, kind: "unit", poll: "hourly", unit: "santander-promos", santander_promos_fetch: { reason: "r" } }).success).toBe(true);
  });
});

describe("ingestRunCompletionSchema units", () => {
  const base = {
    started_at: "2026-11-27T01:00:00Z",
    finished_at: "2026-11-27T01:10:00Z",
    exit_code: 0,
    dry_run: false,
    activity: false,
    santander: null,
    santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false },
  };
  const unit = (id: string, stage: string, after: string[] = []) => ({ id, label: id, stage, after, outcome: "ran" });
  const parses = (units: unknown, steps: unknown[] = []) => ingestRunCompletionSchema.safeParse({ ...base, steps, ...(units === undefined ? {} : { units }) }).success;

  it("accepts a report without units (an older feeder) and one whose shape holds", () => {
    expect(parses(undefined, [{ label: "a", ok: true, seconds: 1 }])).toBe(true);
    expect(parses([unit("mail", "start"), unit("inbox", "feeds", ["mail"])], [{ label: "a", ok: true, seconds: 1, unit: "inbox" }])).toBe(true);
  });

  it("refuses steps naming units without units, an unknown unit, a twice-declared one, a forward wait and a stage going back", () => {
    expect(parses(undefined, [{ label: "a", ok: true, seconds: 1, unit: "mail" }])).toBe(false);
    expect(parses([unit("mail", "start")], [{ label: "a", ok: true, seconds: 1, unit: "ghost" }])).toBe(false);
    expect(parses([unit("mail", "start"), unit("mail", "feeds")])).toBe(false);
    expect(parses([unit("inbox", "feeds", ["mail"]), unit("mail", "start")])).toBe(false);
    expect(parses([unit("mail", "feeds"), unit("inbox", "start", ["mail"])])).toBe(false);
    expect(parses([unit("mail", "start", ["ghost"])])).toBe(false);
  });
});

describe("ingestRunStepSchema failure", () => {
  it("accepts a step without it (an older feeder) and a quiet one, refuses any other value", () => {
    expect(ingestRunStepSchema.safeParse({ label: "Santander promotions", ok: false, seconds: 3, problems: ["wall"] }).success).toBe(true);
    expect(ingestRunStepSchema.safeParse({ label: "Santander promotions", ok: false, seconds: 3, problems: ["wall"], failure: "log" }).success).toBe(true);
    expect(ingestRunStepSchema.safeParse({ label: "Santander promotions", ok: false, seconds: 3, failure: "quiet" }).success).toBe(false);
    expect(ingestRunStepSchema.safeParse({ label: "fetch Santander", ok: false, seconds: 3, failure: "latched" }).success).toBe(true);
  });
});

describe("ingestRunStepSchema failure_class", () => {
  const failed = { label: "fetch Racional", ok: false, seconds: 3 };
  it("accepts a step without it (an older feeder) and each class with a kind of its own", () => {
    expect(ingestRunStepSchema.safeParse(failed).success).toBe(true);
    expect(ingestRunStepSchema.parse({ ...failed, failure_class: { class: "transient", kind: "timeout" } }).failure_class).toEqual({ class: "transient", kind: "timeout" });
    expect(ingestRunStepSchema.safeParse({ ...failed, failure_class: { class: "needs_owner", kind: "passkey" } }).success).toBe(true);
    expect(ingestRunStepSchema.safeParse({ ...failed, failure: "latched", failure_class: { class: "needs_owner", kind: "login_challenge" } }).success).toBe(true);
  });

  it("refuses a kind of the other class, an unknown class or kind, and free text", () => {
    expect(ingestRunStepSchema.safeParse({ ...failed, failure_class: { class: "transient", kind: "passkey" } }).success).toBe(false);
    expect(ingestRunStepSchema.safeParse({ ...failed, failure_class: { class: "unknown", kind: "timeout" } }).success).toBe(false);
    expect(ingestRunStepSchema.safeParse({ ...failed, failure_class: { class: "transient", kind: "site down" } }).success).toBe(false);
    expect(ingestRunStepSchema.safeParse({ ...failed, failure_class: { class: "transient", kind: "timeout", detail: "x" } }).success).toBe(false);
  });
});
