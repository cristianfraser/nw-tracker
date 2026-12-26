import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../paths.js";
import { ClassifiedStepError } from "../stepFailure.js";

/** What the site's document views share (`siteCartolas.ts`, `siteTaxCertificates.ts`): waiting for the view's own call, and filing the PDF. */

export const ANSWER_WAIT_MS = 20_000;

/** The view never made the call it was waited for. */
export class NoAnswerError extends ClassifiedStepError {
  constructor(message: string) {
    super({ class: "transient", kind: "timeout" }, message);
  }
}

/**
 * The read's value once it is known; throws when the view never made the call. That is the transient
 * `timeout`: the step names it and the next run asks again, and nothing is recorded as answered.
 */
export async function answered<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + ANSWER_WAIT_MS;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new NoAnswerError(`no answer for ${what} within ${ANSWER_WAIT_MS / 1000}s`);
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
