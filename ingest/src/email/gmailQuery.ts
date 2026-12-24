/**
 * A Gmail search as standard IMAP criteria, for an inbox that is not Gmail's (`X-GM-RAW` is Gmail's
 * own). It knows the forms the sources use — `from:x`, `subject:(a OR "b c")`, `"phrase"`, and `-` before
 * any — and throws on another, so a new query is written in a form both can answer. `category:` is a
 * Gmail tab that no other server has: leaving it out can only find more mail.
 *
 * // Unverified against Proton Bridge: that an IMAP `TEXT` phrase search finds what Gmail's finds.
 */
import type { SearchObject } from "imapflow";

const TERM = /(-?)(?:([a-z]+):)?(\([^()]*\)|"[^"]*"|[^\s()"]+)/gy;

function alternatives(value: string, query: string): string[] {
  if (!value.startsWith("(")) return [value.replace(/^"|"$/g, "")];
  return value
    .slice(1, -1)
    .split(" OR ")
    .map((v) => {
      const word = v.trim();
      if (!/^("[^"]+"|[^\s"]+)$/.test(word)) throw new Error(`Gmail query not translated to IMAP: «${word}» in ${query}`);
      return word.replace(/^"|"$/g, "");
    });
}

export function gmailQueryAsImap(query: string): SearchObject {
  const terms: SearchObject[] = [];
  let at = 0;
  while (at < query.length) {
    TERM.lastIndex = at;
    const m = TERM.exec(query);
    if (!m) throw new Error(`Gmail query not translated to IMAP: ${query}`);
    at = TERM.lastIndex;
    while (query[at] === " ") at++;
    // Between bare terms `OR` is Gmail's operator, not a word to find.
    if (!m[2] && m[3] === "OR") throw new Error(`Gmail query not translated to IMAP: a top-level OR in ${query}`);
    const [, minus, field = "text", value = ""] = m;
    if (field === "category") continue;
    if (field !== "from" && field !== "subject" && field !== "text") throw new Error(`Gmail query not translated to IMAP: «${field}:» in ${query}`);
    const any = alternatives(value, query).map((v): SearchObject => ({ [field]: v }));
    const term: SearchObject = any.length === 1 ? any[0]! : { or: any };
    terms.push(minus ? { not: term } : term);
  }
  if (terms.length === 0) throw new Error(`Gmail query with nothing to search for: «${query}»`);
  if (terms.length === 1) return terms[0]!;
  // imapflow has no AND of two criteria of one kind: all of them = not (any of them missing).
  return { not: { or: terms.map((t) => ({ not: t })) } };
}
