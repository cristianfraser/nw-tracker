import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ingestRunStepSchema } from "nw-tracker-contracts";
import { runStepRecord } from "./runner/steps.js";
import { assertRunAllowed } from "./runGuard.js";
import { ClassifiedStepError, noteStepFailure, stepFailureClassOf } from "./stepFailure.js";
import { mergeStepFailureClass, readStepResult, STEP_RESULT_ENV } from "./stepResult.js";

/** An error as Playwright's `errors.TimeoutError` is: a subclass named by its `name`. */
class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

const TIMEOUT = { class: "transient", kind: "timeout" } as const;
const PASSKEY = { class: "needs_owner", kind: "passkey" } as const;

describe("stepFailureClassOf", () => {
  it("reads a typed error's class, a timeout by its name, and through causes; anything else is unclassified", () => {
    expect(stepFailureClassOf(new ClassifiedStepError(PASSKEY, "asks for a passkey"))).toEqual(PASSKEY);
    expect(stepFailureClassOf(new TimeoutError("page.goto: Timeout 45000ms exceeded."))).toEqual(TIMEOUT);
    expect(stepFailureClassOf(new Error("wrapped", { cause: new TimeoutError("locator.click") }))).toEqual(TIMEOUT);
    // The message says nothing: a plain error whose text names a timeout stays unclassified.
    expect(stepFailureClassOf(new Error("page.goto: Timeout 45000ms exceeded."))).toBeNull();
    expect(stepFailureClassOf("a string")).toBeNull();
    expect(stepFailureClassOf(null)).toBeNull();
  });
});

describe("mergeStepFailureClass", () => {
  it("is transient only when every failure was, and needs the owner whenever one part does", () => {
    expect(mergeStepFailureClass(TIMEOUT, undefined)).toEqual(TIMEOUT);
    expect(mergeStepFailureClass(TIMEOUT, "unclassified")).toBe("unclassified");
    expect(mergeStepFailureClass("unclassified", TIMEOUT)).toBe("unclassified");
    expect(mergeStepFailureClass("unclassified", PASSKEY)).toEqual(PASSKEY);
    expect(mergeStepFailureClass(TIMEOUT, { class: "transient", kind: "min_gap" })).toEqual(TIMEOUT);
  });
});

describe("a failure's class from the catch site to the run report", () => {
  const dirs: string[] = [];
  const saved = process.env.CFRASER_CSV_DIR;
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    if (saved === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = saved;
  });
  const tempDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "step-failure-"));
    dirs.push(d);
    return d;
  };

  it("records the run guard's refusal as a min gap on the failed step", () => {
    process.env.CFRASER_CSV_DIR = tempDir();
    const env = { [STEP_RESULT_ENV]: path.join(tempDir(), "result.json") };
    assertRunAllowed("racional", 30, false);
    let refused: unknown = null;
    try {
      assertRunAllowed("racional", 30, false);
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(ClassifiedStepError);
    noteStepFailure(refused, env);
    const record = runStepRecord("fetch Racional", false, 2, readStepResult(env[STEP_RESULT_ENV]!));
    expect(record.failure_class).toEqual({ class: "transient", kind: "min_gap" });
    expect(ingestRunStepSchema.safeParse(record).success).toBe(true);
  });

  it("leaves an unclassified failure out, and lets one unclassified part outrank a timeout", () => {
    const env = { [STEP_RESULT_ENV]: path.join(tempDir(), "result.json") };
    noteStepFailure(new TimeoutError("waitForURL"), env);
    noteStepFailure(new Error("the page changed shape"), env);
    expect(readStepResult(env[STEP_RESULT_ENV]!).failure_class).toBe("unclassified");
    expect(runStepRecord("fetch Santander", false, 2, readStepResult(env[STEP_RESULT_ENV]!))).not.toHaveProperty("failure_class");
  });
});

describe("runStepRecord failure_class", () => {
  it("writes the class on a failed step only, never on one the runner killed", () => {
    expect(runStepRecord("fetch Racional", false, 2, { failure_class: PASSKEY })).toMatchObject({ ok: false, failure_class: PASSKEY });
    expect(runStepRecord("fetch Racional", true, 2, { failure_class: PASSKEY })).not.toHaveProperty("failure_class");
    expect(runStepRecord("fetch Racional", false, 600, { failure_class: TIMEOUT }, 600_000)).not.toHaveProperty("failure_class");
    expect(runStepRecord("fetch", false, 2, {})).not.toHaveProperty("failure_class");
  });

  it("takes the class an exit status states when the command reported none", () => {
    const turnstile = { class: "transient", kind: "challenge_token" } as const;
    expect(runStepRecord("fetch Lider BCI", false, 20, {}, null, false, turnstile)).toMatchObject({ failure_class: turnstile });
    expect(runStepRecord("fetch Lider BCI", false, 20, { failure_class: PASSKEY }, null, false, turnstile)).toMatchObject({ failure_class: PASSKEY });
    expect(runStepRecord("fetch Lider BCI", false, 20, { failure_class: "unclassified" }, null, false, turnstile)).not.toHaveProperty("failure_class");
  });
});
