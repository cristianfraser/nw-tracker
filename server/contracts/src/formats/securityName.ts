/**
 * When two printed names of a company or fund are the same name: a broker's mail prints one, a public
 * listing the other, and a trade is booked from their agreeing (`broker_fund_names`). Two questions, each
 * erring towards asking a person:
 *
 *  - **is it the name?** ({@link securityNameKey}) Only spelling is set aside: case, accents, spaces,
 *    punctuation, and whether a legal form is written out («Corporation», «Corp.»). No word is dropped:
 *    «Harbor plc» and «Harbor AG» are two companies, and so may «Harbor» and «Harbor Inc» be;
 *  - **may it be another line of it?** ({@link securityNameStem}) Here the words of {@link NOT_THE_NAME}
 *    are dropped, so a second share class, a preferred, an ADR or the same company under another legal
 *    form counts as a second listing, and nothing is certain.
 */
import { collapseSpaces, foldAccents } from "./text.js";

const WRITTEN_OUT: Readonly<Record<string, string>> = { incorporated: "inc", corporation: "corp", company: "co", limited: "ltd" };

/** Legal forms, share classes and kinds of paper: what tells two lines of one company apart, never two companies. */
const NOT_THE_NAME: ReadonlySet<string> = new Set([
  "inc", "corp", "co", "plc", "pbc", "ltd", "sa", "ag", "nv", "se", "lp", "llc",
  "the", "class", "series", "common", "ordinary", "preferred", "stock", "share", "shares", "adr", "ads", "american", "depositary", "receipt", "receipts",
]);

/** The name as it is compared: its words, spelled one way. */
export function securityNameKey(name: string): string {
  return collapseSpaces(
    foldAccents(name)
      .toLowerCase()
      // Inside a word: «S.A.», «Macy's».
      .replace(/[.'’]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
  )
    .split(" ")
    .map((w) => WRITTEN_OUT[w] ?? w)
    .join(" ");
}

/** What is left of a name without {@link NOT_THE_NAME} and lone letters; the whole name when nothing is. */
function securityNameStem(name: string): string {
  const key = securityNameKey(name);
  const left = key.split(" ").filter((w) => !NOT_THE_NAME.has(w) && !/^\p{L}$/u.test(w));
  return left.length > 0 ? left.join(" ") : key;
}

/**
 * The listings of a name: `exact`, those whose full name (the first each prints) is it; `alike`, those and
 * every other line that may be of the same company under any of its names. One listing is certain only
 * when it is both alone.
 */
export function listingsOfName<T extends { names: readonly string[] }>(name: string, listings: readonly T[]): { exact: T[]; alike: T[] } {
  const key = securityNameKey(name);
  if (key === "") return { exact: [], alike: [] };
  const stem = securityNameStem(name);
  const isExact = (l: T) => l.names[0] != null && securityNameKey(l.names[0]) === key;
  return { exact: listings.filter(isExact), alike: listings.filter((l) => isExact(l) || l.names.some((n) => securityNameStem(n) === stem)) };
}
