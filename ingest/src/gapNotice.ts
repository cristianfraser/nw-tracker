/**
 * The standing notice of an old gap in the history: what is missing, item by item, as many as its text
 * holds and the rest counted. Its items are its facts, so closed by hand it stays listed in Activity and
 * comes back only when another joins; a list too long for facts goes without them, never cut.
 */
import { INGEST_NOTICE_FACTS_MAX, INGEST_RUN_STEP_LINE_MAX } from "nw-tracker-contracts";

export type KeyedNotice = { subject: string; text: string; facts?: string[] };

export function gapNotice(subject: string, head: string, items: readonly string[]): KeyedNotice[] {
  const listed = [...new Set(items)].sort();
  if (listed.length === 0) return [];
  const reserve = "; and 9999 more.".length;
  let list = "";
  let shown = 0;
  for (const item of listed) {
    const next = list === "" ? item : `${list}; ${item}`;
    if (head.length + 2 + next.length + reserve > INGEST_RUN_STEP_LINE_MAX) break;
    list = next;
    shown += 1;
  }
  const rest = listed.length - shown;
  return [{ subject, text: `${head} ${list}${rest > 0 ? `; and ${rest} more` : ""}.`, ...(listed.length <= INGEST_NOTICE_FACTS_MAX ? { facts: listed } : {}) }];
}
