/**
 * The checks on a prepared code fix (docs/condition-triage-plan.md §4.5 step 2), pure over the
 * branch's diff: its size (at most 5 files and 200 changed lines, nothing under server/migrations,
 * scripts or .githooks) and the privacy scan (every amount, symbol, account name and id of the real
 * slice searched in the added lines, the commit message and the explanation). Also the preparing
 * call's answer schema (§4.6 part 1). No database: the slice's terms come from the child.
 */
import { z } from "zod";

/** What the preparing call answers besides its edits: the review's explanation, its prediction and the commit message. */
export const codeAnswerSchema = z
  .object({
    what_went_wrong: z.string().min(1).max(2000),
    why: z.string().min(1).max(2000),
    the_fix: z.string().min(1).max(1000),
    what_else: z.string().min(1).max(2000),
    the_test: z.string().min(1).max(1000),
    predicted: z.array(z.object({ endpoint: z.string().min(1).max(200), path: z.string().min(1).max(500) }).strict()).max(200),
    commit_message: z.string().min(1).max(500),
  })
  .strict();
export type CodeAnswer = z.infer<typeof codeAnswerSchema>;

/** One file of `git diff --numstat` (a binary file counts its lines as null). */
export type NumstatFile = { path: string; added: number | null; removed: number | null };

export function parseNumstat(text: string): NumstatFile[] {
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const [added, removed, ...rest] = l.split("\t");
      return { path: rest.join("\t"), added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) };
    });
}

export const PATCH_MAX_FILES = 5;
export const PATCH_MAX_LINES = 200;
const PATCH_FORBIDDEN = ["server/migrations/", "scripts/", ".githooks/"];

/** Why a branch is too large or touches what a prepared fix may not; empty when it passes. */
export function patchSizeProblems(files: readonly NumstatFile[]): string[] {
  const out: string[] = [];
  if (files.length === 0) out.push("the call changed nothing");
  if (files.length > PATCH_MAX_FILES) out.push(`${files.length} files changed (at most ${PATCH_MAX_FILES})`);
  const lines = files.reduce((n, f) => n + (f.added ?? 0) + (f.removed ?? 0), 0);
  if (lines > PATCH_MAX_LINES) out.push(`${lines} lines changed (at most ${PATCH_MAX_LINES})`);
  for (const f of files) {
    const forbidden = PATCH_FORBIDDEN.find((p) => f.path.startsWith(p) || f.path.includes(` => ${p}`));
    if (forbidden != null) out.push(`${f.path} is under ${forbidden}`);
    if (f.added == null) out.push(`${f.path} is a binary file`);
  }
  return out;
}

/**
 * The real slice's values a patch must not carry: figures (as written in code, three digits or
 * more), days, ids (three digits or more), names and the symbol. Built in the child from the slice.
 */
export type PrivacyTerms = { figures: string[]; days: string[]; ids: string[]; texts: string[]; symbols: string[] };

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The lines a diff adds (not its headers). */
function addedLines(diff: string): string {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .join("\n");
}

/**
 * Each real value found in the patch's added lines or in `texts` (the commit message, the
 * explanation), named by kind only (the value itself stays out of the review). Empty when clean.
 */
export function privacyHits(diff: string, texts: readonly string[], terms: PrivacyTerms): string[] {
  const haystack = [addedLines(diff), ...texts].join("\n");
  const lower = haystack.toLowerCase();
  const out = new Set<string>();
  const whole = (value: string) => new RegExp(`(?<![\\w.])${escape(value)}(?![\\w]|\\.\\d)`).test(haystack);
  for (const f of terms.figures) if (whole(f)) out.add("an amount or share count of the real slice");
  for (const d of terms.days) if (haystack.includes(d)) out.add("a day of the real slice");
  for (const id of terms.ids) if (whole(id)) out.add("a row id of the real slice");
  for (const s of terms.symbols) if (new RegExp(`\\b${escape(s)}\\b`).test(haystack)) out.add("the real symbol");
  for (const t of terms.texts) if (lower.includes(t.toLowerCase())) out.add("a name or text of the real slice");
  return [...out];
}
