/**
 * When two printed names of a company or fund are the same name: a broker's mail prints one, a public
 * listing the other, and a trade is booked from their agreeing (`broker_fund_names`). So only spelling
 * is set aside: case, accents, spaces, punctuation, and the legal form the name ends in. Nothing is
 * matched by likeness or by its beginning, and a share class is part of the name.
 */
import { collapseSpaces, foldAccents } from "./text.js";

const LEGAL_FORMS: ReadonlySet<string> = new Set([
  "inc", "incorporated", "corp", "corporation", "co", "company", "plc", "pbc", "ltd", "limited", "sa", "ag", "nv", "se", "lp", "llc",
]);

/** The name as it is compared. Never empty for a name with a letter or digit: its last word stays, legal form or not. */
export function securityNameKey(name: string): string {
  const words = collapseSpaces(
    foldAccents(name)
      .toLowerCase()
      // Inside a word: «S.A.», «Macy's».
      .replace(/[.'’]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
  ).split(" ");
  while (words.length > 1 && LEGAL_FORMS.has(words.at(-1) ?? "")) words.pop();
  return words.join(" ");
}

/** The listings that print exactly `name`, under any of the names each prints. */
export function listingsNamed<T extends { names: readonly string[] }>(name: string, listings: readonly T[]): T[] {
  const key = securityNameKey(name);
  return key === "" ? [] : listings.filter((l) => l.names.some((n) => securityNameKey(n) === key));
}
