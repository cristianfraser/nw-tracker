import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readStepResult, reportKeyedNotices, reportStepResult, STEP_RESULT_ENV } from "./stepResult.js";

describe("reportStepResult", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("adds up the notices of several reports while other fields take the latest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-result-"));
    dirs.push(dir);
    const env = { [STEP_RESULT_ENV]: path.join(dir, "1.json") };
    reportStepResult({ staged: 1, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }, env);
    reportStepResult({ staged: 2 }, env);
    reportStepResult({ notices: ["Not fetched: B.pdf is over the 25 MB bound"] }, env);
    expect(readStepResult(env[STEP_RESULT_ENV]!)).toEqual({ staged: 2, notices: ["Not fetched: A.pdf is over the 25 MB bound", "Not fetched: B.pdf is over the 25 MB bound"] });
  });

  it("writes no empty notice list", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-result-"));
    dirs.push(dir);
    const env = { [STEP_RESULT_ENV]: path.join(dir, "1.json") };
    reportStepResult({ notices: [] }, env);
    expect(readStepResult(env[STEP_RESULT_ENV]!)).toEqual({});
  });

  it("adds up the keyed notices of several reports: the families judged and each key once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-result-"));
    dirs.push(dir);
    const env = { [STEP_RESULT_ENV]: path.join(dir, "1.json") };
    reportKeyedNotices("santander-card-listing", [{ subject: "1234-clp", text: "short" }, { subject: "1234-clp", text: "short again" }], env);
    reportKeyedNotices("santander-card-listing", [{ subject: "1234-clp", text: "short" }, { subject: "5678-usd", text: "short too", facts: ["a", "b"] }], env);
    reportKeyedNotices("santander-checking-usd", [], env);
    expect(readStepResult(env[STEP_RESULT_ENV]!)).toEqual({
      keyed_notices: {
        families: ["santander-card-listing", "santander-checking-usd"],
        notices: [
          { key: "ingest-notice:santander-card-listing:1234-clp", text: "short" },
          { key: "ingest-notice:santander-card-listing:5678-usd", text: "short too", facts: ["a", "b"] },
        ],
      },
    });
  });

  it("a judgment of some subjects says so, and one of no subject reports nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-result-"));
    dirs.push(dir);
    const env = { [STEP_RESULT_ENV]: path.join(dir, "1.json") };
    reportKeyedNotices("lider-card-listing", [], env, { subjectPrefixes: [] });
    expect(readStepResult(env[STEP_RESULT_ENV]!)).toEqual({});
    reportKeyedNotices("lider-card-listing", [], env, { subjectPrefixes: ["1234-", "1234-"] });
    expect(readStepResult(env[STEP_RESULT_ENV]!)).toEqual({
      keyed_notices: { families: ["lider-card-listing"], scopes: [{ family: "lider-card-listing", subject_prefixes: ["1234-"] }], notices: [] },
    });
  });

  it("refuses a subject that is not a short lowercase slug (an amount, free text)", () => {
    expect(() => reportKeyedNotices("racional-detail", [{ subject: "$1.000", text: "x" }], {})).toThrow();
  });
});
