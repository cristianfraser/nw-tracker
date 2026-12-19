import type { IngestStepFailureClass } from "nw-tracker-contracts";
import { reportStepResult } from "./stepResult.js";

/**
 * What a step's failure is, decided where the error is known (contracts `IngestStepFailureClass`),
 * never read off its message: the triage's `ingest-unit:` rules read the class the run report
 * carries. A fetcher's own refusal throws a {@link ClassifiedStepError}; a Playwright wait that ran
 * out is a `TimeoutError` by its `name` (the check `navigation.ts` makes); anything else is
 * unclassified.
 */

/** A failure whose source knows what it is: the min-gap guard, a passkey prompt, a login field that did not take. */
export class ClassifiedStepError extends Error {
  constructor(
    readonly failureClass: IngestStepFailureClass,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ClassifiedStepError";
  }
}

/** Causes followed at most this deep (a cycle ends there). */
const MAX_CAUSE_DEPTH = 5;

/**
 * The class of a failure: the first {@link ClassifiedStepError} or Playwright `TimeoutError` on its
 * `cause` chain (the error itself first), else null — unclassified.
 */
export function stepFailureClassOf(err: unknown): IngestStepFailureClass | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (current instanceof ClassifiedStepError) return current.failureClass;
    if (current.name === "TimeoutError") return { class: "transient", kind: "timeout" };
    current = current.cause;
  }
  return null;
}

/**
 * Report a failure's class in the step's result (`unclassified` when it has none); a no-op outside
 * a run. Call it where an error becomes the step's failure — a fetcher's top-level catch, an inner
 * step recorded as failed — never for an error a retry recovered from. `null`: a failure with no
 * error behind it (a step skipped because the browser died), unclassified.
 */
export function noteStepFailure(err: unknown, env: NodeJS.ProcessEnv = process.env): void {
  reportStepResult({ failure_class: stepFailureClassOf(err) ?? "unclassified" }, env);
}
