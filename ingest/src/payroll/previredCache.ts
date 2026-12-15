/**
 * What `import:previred-indicators` keeps between runs, so a night with no new month neither reads
 * the ~110 staged PDFs again nor sends their months:
 *
 * - `cfraser/previred-indicadores/.text/<sha256 of the PDF>.txt`: `pdftotext -layout`'s output for
 *   that file. The text, not the reading: the parser runs on it every time, so a parser change still
 *   reads every month again.
 * - `cfraser/previred-indicadores/.sent.json`: per month, the sha256 of the payload the server last
 *   accepted. A month whose payload is the same is not sent again (the server stores months one by
 *   one, so a partial send is complete); `--force` sends every month.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../paths.js";
import { readJsonStateFile } from "../stateFile.js";

const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** The PDF's layout text, from the cache when this file was read before; `read` makes it otherwise. */
export function cachedPdfText(dir: string, file: string, read: (file: string) => string): string {
  const textDir = path.join(dir, ".text");
  const cached = path.join(textDir, `${sha256Hex(fs.readFileSync(file))}.txt`);
  if (fs.existsSync(cached)) return fs.readFileSync(cached, "utf8");
  const text = read(file);
  fs.mkdirSync(textDir, { recursive: true });
  writeFileAtomic(cached, text);
  return text;
}

export type SentMonths = Record<string, string>;

const sentFile = (dir: string): string => path.join(dir, ".sent.json");

export function readSentMonths(dir: string): SentMonths {
  const raw = readJsonStateFile(sentFile(dir));
  if (raw == null) return {};
  const months = raw.months;
  if (months == null || typeof months !== "object" || Array.isArray(months)) throw new Error(`${sentFile(dir)} has no "months" object — fix or delete it`);
  return months as SentMonths;
}

/** A month's payload digest (its fields are built in one order every run). */
export function monthDigest(month: { period_month: string }): string {
  return sha256Hex(JSON.stringify(month));
}

/** The months to send: every one with `force`, else those whose payload differs from the last accepted send. */
export function monthsToSend<M extends { period_month: string }>(months: readonly M[], sent: SentMonths, force: boolean): M[] {
  return force ? [...months] : months.filter((m) => sent[m.period_month] !== monthDigest(m));
}

/** Record the months the server accepted, written whole (temp file + rename). */
export function recordSentMonths(dir: string, sent: SentMonths, accepted: readonly { period_month: string }[]): void {
  const next: SentMonths = { ...sent };
  for (const m of accepted) next[m.period_month] = monthDigest(m);
  writeFileAtomic(sentFile(dir), JSON.stringify({ months: next }, null, 2) + "\n");
}
