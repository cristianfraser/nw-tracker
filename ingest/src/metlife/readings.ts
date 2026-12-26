/**
 * The portal's answers as they are kept, one folder per reading: `cfraser/metlife-readings/read-<stamp>/`,
 * `credits.json`, `pending.json`, `history.json` and, of the older cuotas, `history-<n>.json`. All of them
 * are kept, a few kilobytes each. A read is sent from its folder (`read.ts`), so one that is read again
 * goes the same way. Readings up to 2026-12-26 are in `metlife-captures/`, beside the supervised ones.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveCaptureDir, resolveReadingsDir } from "../paths.js";
import type { MetlifeApiCall } from "./statement.js";

const READING_RE = /^read-/;

/** What the statement reads of a call: the answer, and of the request the credit and the days it was about. */
function kept({ url, status, requestBody, responseBody, receivedAt }: MetlifeApiCall): MetlifeApiCall {
  const asked = new URL(url);
  const about = new URL(asked.pathname, asked.origin);
  for (const name of ["poliza", "mortgage"]) {
    const value = asked.searchParams.get(name);
    if (value !== null) about.searchParams.set(name, value);
  }
  const { products, dateRange } = (requestBody !== null && typeof requestBody === "object" ? requestBody : {}) as { products?: unknown; dateRange?: unknown };
  return { url: about.href, status, requestBody: requestBody === null ? null : { products, dateRange }, responseBody, receivedAt };
}

export function metlifeReadingDir(stamp: string): string {
  return path.join(resolveReadingsDir("metlife"), `read-${stamp}`);
}

export function keepMetlifeAnswer(dir: string, name: string, call: MetlifeApiCall): void {
  fs.writeFileSync(path.join(ensureDir(dir), `${name}.json`), JSON.stringify(kept(call), null, 2));
}

/** The folder of every reading kept, oldest first. */
export function keptMetlifeReadings(): string[] {
  return [resolveCaptureDir("metlife"), resolveReadingsDir("metlife")]
    .flatMap((root) => (fs.existsSync(root) ? fs.readdirSync(root).filter((n) => READING_RE.test(n)).map((n) => path.join(root, n)) : []))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

/** A reading's ref, the same whenever its folder is sent. */
export const metlifeReadingRef = (dir: string): string => `metlife-read-${path.basename(dir).replace(READING_RE, "")}`;
