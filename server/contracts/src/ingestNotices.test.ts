import { describe, expect, it } from "vitest";
import { ingestKeyedNoticesSchema, ingestNoticeConditionKey, ingestNoticeFamilyOfKey, ingestNoticeSubject, keyedNoticesJudge, mergeKeyedNotices } from "./ingestNotices.js";
import { ingestRunCompletionSchema, ingestRunStepSchema } from "./runs.js";
import { ingestTaskResultSchema } from "./tasks.js";

describe("keyed notice keys", () => {
  it("builds a key from a family and a subject, and refuses an amount or free text as the subject", () => {
    expect(ingestNoticeConditionKey("santander-card-listing", "1234-clp")).toBe("ingest-notice:santander-card-listing:1234-clp");
    expect(ingestNoticeFamilyOfKey("ingest-notice:racional-detail:racional")).toBe("racional-detail");
    expect(ingestNoticeFamilyOfKey("ingest-notice:nobody:x")).toBeNull();
    expect(() => ingestNoticeConditionKey("santander-card-listing", "$1.234")).toThrow();
    expect(() => ingestNoticeConditionKey("santander-card-listing", "Card 1234")).toThrow();
    expect(() => ingestNoticeConditionKey("nobody" as never, "x")).toThrow();
  });

  it("holds every notice to a family the step judged, each key once", () => {
    const key = ingestNoticeConditionKey("lider-card-listing", "9876-clp");
    expect(ingestKeyedNoticesSchema.safeParse({ families: ["lider-card-listing"], notices: [] }).success).toBe(true);
    expect(ingestKeyedNoticesSchema.safeParse({ families: ["lider-card-listing"], notices: [{ key, text: "short" }] }).success).toBe(true);
    expect(ingestKeyedNoticesSchema.safeParse({ families: ["santander-card-listing"], notices: [{ key, text: "short" }] }).success).toBe(false);
    expect(ingestKeyedNoticesSchema.safeParse({ families: ["lider-card-listing"], notices: [{ key, text: "a" }, { key, text: "b" }] }).success).toBe(false);
    expect(ingestKeyedNoticesSchema.safeParse({ families: [], notices: [] }).success).toBe(false);
  });

  it("merges two judgments of one step", () => {
    const a = ingestNoticeConditionKey("backup-db-mail-size", "db");
    expect(mergeKeyedNotices({ families: ["backup-db-mail-size"], notices: [{ key: a, text: "big" }] }, { families: ["racional-detail"], notices: [] })).toEqual({
      families: ["backup-db-mail-size", "racional-detail"],
      notices: [{ key: a, text: "big" }],
    });
    expect(mergeKeyedNotices(undefined, undefined)).toBeUndefined();
  });
});

describe("scoped judgments and subjects", () => {
  it("a subject from a source's names is always a valid subject", () => {
    expect(ingestNoticeSubject("****1234", "CLP")).toBe("1234-clp");
    expect(ingestNoticeSubject("--")).toBe("unnamed");
    expect(() => ingestNoticeConditionKey("racional-detail", ingestNoticeSubject("Ñandú $1.000", "x".repeat(60)))).not.toThrow();
  });

  it("a scope narrows the family to its subjects; merging a whole judgment with a scoped one is whole", () => {
    const k1234 = ingestNoticeConditionKey("santander-card-listing", "1234-clp");
    const k5678 = ingestNoticeConditionKey("santander-card-listing", "5678-usd");
    const scoped = { families: ["santander-card-listing" as const], scopes: [{ family: "santander-card-listing" as const, subject_prefixes: ["1234-"] }], notices: [] };
    expect(keyedNoticesJudge(scoped, k1234)).toBe(true);
    expect(keyedNoticesJudge(scoped, k5678)).toBe(false);
    expect(ingestKeyedNoticesSchema.safeParse(scoped).success).toBe(true);
    expect(ingestKeyedNoticesSchema.safeParse({ ...scoped, notices: [{ key: k5678, text: "x" }] }).success).toBe(false);
    const whole = { families: ["santander-card-listing" as const], notices: [] };
    expect(mergeKeyedNotices(scoped, whole)).toEqual(whole);
    expect(mergeKeyedNotices(scoped, { ...scoped, scopes: [{ family: "santander-card-listing", subject_prefixes: ["5678-"] }] })?.scopes).toEqual([
      { family: "santander-card-listing", subject_prefixes: ["1234-", "5678-"] },
    ]);
  });
});

describe("the skew rule for the new report fields", () => {
  it("an older feeder's report — no keyed notices, no latch kind — parses", () => {
    const report = ingestRunCompletionSchema.safeParse({
      started_at: "2026-11-27T01:00:00Z",
      finished_at: "2026-11-27T01:10:00Z",
      exit_code: 1,
      steps: [{ label: "fetch Santander", ok: false, seconds: 3, problems: ["x"], unit: "santander-session" }],
      dry_run: false,
      activity: false,
      santander: null,
      santander_state: { last_attempt_at: null, last_success_at: null, login_latched: true },
      units: [{ id: "santander-session", label: "Santander session", stage: "start", after: [], outcome: "ran" }],
    });
    expect(report.success).toBe(true);
    expect(ingestTaskResultSchema.safeParse({ task: "contribuciones_bills", ok: true, report: [] }).success).toBe(true);
  });

  it("a step carries its keyed notices, and refuses a key outside the families", () => {
    const key = ingestNoticeConditionKey("santander-checking-usd", "usd");
    expect(ingestRunStepSchema.safeParse({ label: "a", ok: true, seconds: 1, keyed_notices: { families: ["santander-checking-usd"], notices: [{ key, text: "not reached" }] } }).success).toBe(true);
    expect(ingestRunStepSchema.safeParse({ label: "a", ok: true, seconds: 1, keyed_notices: { families: ["santander-checking-usd"], notices: [{ key: "ingest:nightly", text: "x" }] } }).success).toBe(false);
  });
});
