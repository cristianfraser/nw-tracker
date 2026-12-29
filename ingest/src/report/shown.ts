/**
 * The only text the problem report can hold. A {@link Shown} is made by the functions here: a word of
 * a list in the code, a count, a rounded size, an instant, or a sentence written in the code around
 * those. A plain string is not one, so a value read off the installation does not compile into a line.
 */
declare const shownBrand: unique symbol;
export type Shown = string & { readonly [shownBrand]: true };

/** What stands for a stored word its list lacks: a newer or older version's, or no word of the code's at all. */
export const UNLISTED = "(not in this version's list)" as Shown;

/** A sentence of the code, with values that are already shown. */
export function line(text: TemplateStringsArray, ...values: Shown[]): Shown {
  return text.reduce((out, chunk, i) => `${out}${values[i - 1] ?? ""}${chunk}`) as Shown;
}

export const joined = (values: readonly Shown[], separator: ", " | "; " | " < "): Shown => values.join(separator) as Shown;

/** `value` when `list`, which comes from the code, has it. */
export function listed(value: string | null, list: Iterable<string>): Shown {
  if (value !== null) for (const word of list) if (word === value) return word as Shown;
  return UNLISTED;
}

/**
 * A text the code itself wrote, from a caller that knows every value in it is one of the above. Each
 * call says which text it is.
 */
export const writtenInCode = (text: string): Shown => text as Shown;

// No number below reaches seven digits, which the last check (`privacyCheck.ts`) reads as an account's.
export const count = (n: number): Shown => (n > 999_999 ? "over 999999" : String(Math.trunc(n))) as Shown;

export const megabytes = (bytes: number): Shown => (bytes > 99_999 * 1_048_576 ? "over 99999 MB" : `${(bytes / 1_048_576).toFixed(1)} MB`) as Shown;

/** A program's version: up to three numbers. */
export const version = (text: string): Shown => (/^\d{1,2}(\.\d{1,2}){0,2}$/.test(text) ? (text as Shown) : ("(no version)" as Shown));

export const yesNo = (value: boolean): Shown => (value ? "yes" : "no") as Shown;

/** An instant to the minute, in UTC: the computer's time zone is not said. */
export function moment(iso: string): Shown {
  const at = new Date(iso);
  return (Number.isNaN(at.getTime()) || !/^20/.test(at.toISOString()) ? "at an unknown time" : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`) as Shown;
}

const DAY_MS = 86_400_000;

/** How long ago something was, coarsely. */
export function since(at: Date | null, now: Date): Shown {
  if (at === null || Number.isNaN(at.getTime())) return "at an unknown time" as Shown;
  const days = (now.getTime() - at.getTime()) / DAY_MS;
  return (days < 1 ? "in the last day" : days < 7 ? "in the last week" : days < 31 ? "in the last month" : "more than a month ago") as Shown;
}

export type ReportSection = { title: string; lines: Shown[] };
export type ProblemReport = { sections: ReportSection[]; /** This checkout's commit, which the last check must not take for a number. */ commit: string | null };
