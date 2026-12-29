/**
 * The last look at the report before it is written. The report holds nothing personal by how it is
 * made (`shown.ts`); this refuses to write it if that ever fails, naming the section and the kind of
 * value, never the value.
 */
import os from "node:os";
import type { ProblemReport } from "./problemReport.js";

const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["a RUT", /(?<![\w.])\d{1,2}\.?\d{3}\.?\d{3}\s?[-‐–]\s?[\dkK](?!\w)/],
  ["an e-mail address", /[^\s@«»()]+@[^\s@«»()]+\.[^\s@«»()]+/],
  ["an address of the web", /[a-z][a-z0-9+.-]*:\/\//i],
  ["an IP address", /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/],
  ["a path of this computer", /(?:^|[\s("'«:=])(?:~|\/(?:Users|home|private|var|tmp|Volumes|opt))\//],
  ["a long number", /\d(?:[ .,-]?\d){6,}/],
];

/** The instants the report prints (`moment`), which read as long numbers. */
const INSTANT = /\b20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) [0-2]\d:[0-5]\d UTC/g;

/** The kind of personal value `text` seems to hold, or null. `commit` is this checkout's, whose hexadecimal digits may run long. */
export function personalValueIn(text: string, commit: string | null = null): string | null {
  const read = (commit === null ? text : text.replaceAll(commit, "(commit)")).replaceAll(INSTANT, "(instant)");
  if (read.includes(os.homedir())) return "the home folder";
  // «name.local» or «Name-MacBook»; a bare word may be one the report writes itself.
  if (/[-.]/.test(os.hostname()) && read.includes(os.hostname())) return "this computer's name";
  return PATTERNS.find(([, pattern]) => pattern.test(read))?.[0] ?? null;
}

/** The report's sections that seem to hold a personal value, each with its kind. Any of them stops the whole file. */
export function personalSections({ sections, commit }: ProblemReport): { title: string; found: string }[] {
  return sections.flatMap(({ title, lines }) => {
    const found = personalValueIn(lines.join("\n"), commit);
    return found === null ? [] : [{ title, found }];
  });
}
