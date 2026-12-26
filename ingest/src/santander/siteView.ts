import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../paths.js";
import { ClassifiedStepError, stepFailureClassOf } from "../stepFailure.js";
import { mergeStepFailureClass, type StepFailureClassReport } from "../stepResult.js";
import { NoBankAnswerError } from "./payload.js";

/** What the site's document views share (`siteCartolas.ts`, `siteTaxCertificates.ts`): waiting for the view's own call, and filing the PDF. */

export const ANSWER_WAIT_MS = 20_000;

/**
 * The read's value once it is known; throws when the view never made the call. That is the transient
 * `timeout`: the step names it and the next run asks again, and nothing is recorded as answered.
 */
export async function answered<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + ANSWER_WAIT_MS;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new NoBankAnswerError(`no answer for ${what} within ${ANSWER_WAIT_MS / 1000}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Write a document the site handed over; throws when it is no PDF. */
export function writePdf(bytes: Buffer, what: string, dir: string, name: string): string {
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`${what}: the download is no PDF (${bytes.length} bytes)`);
  const file = path.join(ensureDir(dir), name);
  fs.writeFileSync(file, bytes);
  return file;
}

export type Failure = { label: string; month: string | null; reason: string; failureClass: StepFailureClassReport };

export const failureClassOf = (err: unknown): StepFailureClassReport => stepFailureClassOf(err) ?? "unclassified";

/**
 * A step's failure after it asked for everything: one line, by reason, the reason before what it names
 * (the run report cuts the line's end). Its class is transient only when every failure's was
 * (`mergeStepFailureClass`).
 */
export function stepError(failures: readonly Failure[], summary: string): Error {
  const byReason = new Map<string, Failure[]>();
  for (const f of failures) byReason.set(f.reason, [...(byReason.get(f.reason) ?? []), f]);
  const failed = [...byReason].map(([reason, group]) => `${reason}: ${group.map((f) => (f.month ? `${f.label} ${f.month}` : f.label)).join(", ")}`);
  const message = `failed: ${failed.join("; ")} — ${summary}`;
  const failureClass = failures.map((f) => f.failureClass).reduce<StepFailureClassReport | undefined>(mergeStepFailureClass, undefined);
  return failureClass === undefined || failureClass === "unclassified" ? new Error(message) : new ClassifiedStepError(failureClass, message);
}
