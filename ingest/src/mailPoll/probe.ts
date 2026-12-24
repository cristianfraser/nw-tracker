/**
 * The mail probe: one pass over what reached each inbox's All Mail since the last one, noting which mail
 * commands (`routes.ts`) it matches. An accelerator, not the gate of record (`dueState.ts`: the
 * hourly floor makes every command due anyway).
 *
 * - `{from}` / `{from, subject}` routes are matched here on the new envelopes, with IMAP FROM's
 *   semantics: a case-insensitive substring of the sender's address or display name.
 * - `{gmraw}` routes are searched from ~15 minutes back, since Gmail's search index
 *   lags the mailbox; UIDs a command already matched or handled are not matched again.
 * - A first run, or a changed UIDVALIDITY, only records where an inbox stands.
 */
import type { ImapFlow } from "imapflow";
import { log } from "../log.js";
import type { MailSession, MailSessionOptions } from "../email/imapSession.js";
import { failedSearchError, mailboxSnapshot, serverQuery, withAllMail } from "../email/mailFetcher.js";
import { MAIL_POLL_ROUTES, type MailPollAtomId, type MailRoute } from "./routes.js";
import { MAIL_PROBE_MEMORY_MINUTES, mailRef, noteMatches, type InboxPosition, type MailDueState } from "./dueState.js";

/** More new UIDs than this are not read: the probe advances and the hourly floor covers them. */
export const MAIL_PROBE_MAX_UIDS = 500;

/** The Gmail-query routes search from the UID the probe had reached this long ago. */
export const GMRAW_LAG_MINUTES = 15;

/**
 * No second attempt at a connection: the next probe is minutes away, and the retry pauses add up to
 * the child's time limit (`probeChild.ts`).
 */
export const PROBE_SESSION_OPTIONS: MailSessionOptions = { delaysMs: [] };

type Envelope = { uid: number; senders: string[]; subject: string };

export type ProbeRoutes = Readonly<Record<MailPollAtomId, () => MailRoute[]>>;

/** An envelope's sender, as IMAP FROM matches it: address and display name, lowercased. */
function sendersOf(from: { name?: string; address?: string }[] | undefined): string[] {
  return (from ?? []).flatMap((a) => [a.address, a.name]).filter((s): s is string => typeof s === "string" && s !== "").map((s) => s.toLowerCase());
}

export function routeMatchesEnvelope(query: MailRoute["query"], e: Pick<Envelope, "senders" | "subject">): boolean {
  if (!("from" in query)) return false;
  const from = query.from.toLowerCase();
  if (!e.senders.some((s) => s.includes(from))) return false;
  return query.subject === undefined || e.subject.toLowerCase().includes(query.subject.toLowerCase());
}

async function fetchEnvelopes(client: ImapFlow, lo: number, hi: number): Promise<Envelope[]> {
  const out: Envelope[] = [];
  for await (const msg of client.fetch(`${lo}:${hi}`, { envelope: true, uid: true }, { uid: true })) {
    if (msg.uid < lo || msg.uid > hi) continue;
    out.push({ uid: msg.uid, senders: sendersOf(msg.envelope?.from), subject: String(msg.envelope?.subject ?? "") });
  }
  return out;
}

/** The UID the probe had reached `GMRAW_LAG_MINUTES` ago (the newest mark that old; else the oldest mark; else the current one). */
function lagUid(at: InboxPosition, now: Date): number {
  const cut = now.getTime() - GMRAW_LAG_MINUTES * 60_000;
  const old = at.uid_marks.filter((m) => Date.parse(m.at) <= cut);
  const mark = old.length > 0 ? old[old.length - 1] : at.uid_marks[0];
  return mark ? mark.uid : at.through_uid;
}

function withMark(at: InboxPosition, through: number, now: Date): InboxPosition["uid_marks"] {
  const from = now.getTime() - MAIL_PROBE_MEMORY_MINUTES * 60_000;
  return [...at.uid_marks, { at: now.toISOString(), uid: through }].filter((m) => Date.parse(m.at) >= from);
}

/**
 * One pass over every inbox's All Mail; the returned state is the input's with matches noted and the
 * positions advanced. `save` gets it after each inbox, so a kill or a later failure keeps what was read.
 */
export async function probeMail(
  session: MailSession,
  state: MailDueState,
  now: Date,
  routes: ProbeRoutes = MAIL_POLL_ROUTES,
  save?: (state: MailDueState) => void
): Promise<{ state: MailDueState; scanned: number }> {
  let next = state;
  let scanned = 0;
  await session.runAll("mail probe", async (client, inbox) => {
    const r = await withAllMail(client, () => probeInbox(client, inbox.address, next, now, routes));
    next = r.state;
    scanned += r.scanned;
    save?.(next);
  });
  return { state: next, scanned };
}

async function probeInbox(client: ImapFlow, address: string, state: MailDueState, now: Date, routes: ProbeRoutes): Promise<{ state: MailDueState; scanned: number }> {
  const box = mailboxSnapshot(client);
  const through = box.uidNext - 1;
  const moved = (s: MailDueState, position: InboxPosition): MailDueState => ({ ...s, inboxes: { ...s.inboxes, [address]: position } });
  const at = state.inboxes[address];
  if (!at || at.uid_validity !== box.uidValidity) {
    log(`mail probe: ${at ? "UIDVALIDITY changed" : "first run"}, now at UID ${through}`);
    return { state: moved(state, { uid_validity: box.uidValidity, through_uid: through, uid_marks: [{ at: now.toISOString(), uid: through }] }), scanned: 0 };
  }
  const matches = new Map<MailPollAtomId, string[]>();
  const add = (atom: MailPollAtomId, uid: number) => matches.set(atom, [...(matches.get(atom) ?? []), mailRef(address, uid)]);
  const atoms = Object.keys(routes) as MailPollAtomId[];
  const lo = at.through_uid + 1;
  const count = through - at.through_uid;
  const routesOf = new Map(atoms.map((atom) => [atom, routes[atom]()] as const));

  let scanned = 0;
  if (count > MAIL_PROBE_MAX_UIDS) {
    log(`mail probe: ${count} new messages (over ${MAIL_PROBE_MAX_UIDS}), not read; the hourly floor covers them`);
  } else if (count > 0) {
    const envelopes = await fetchEnvelopes(client, lo, through);
    scanned = envelopes.length;
    for (const e of envelopes) {
      for (const [atom, rs] of routesOf) if (rs.some((r) => routeMatchesEnvelope(r.query, e))) add(atom, e.uid);
    }
  }

  // Gmail-query routes: one search per distinct query, from the lagged UID.
  const gmrawLo = Math.min(lagUid(at, now), at.through_uid);
  const queries = new Map<string, MailPollAtomId[]>();
  for (const [atom, rs] of routesOf)
    for (const r of rs) {
      if (!("gmraw" in r.query)) continue;
      const atomsOfQuery = queries.get(r.query.gmraw) ?? [];
      if (!atomsOfQuery.includes(atom)) atomsOfQuery.push(atom);
      queries.set(r.query.gmraw, atomsOfQuery);
    }
  for (const [gmraw, owners] of queries) {
    const found = await client.search({ ...serverQuery(client, { gmraw }), uid: `${gmrawLo + 1}:*` }, { uid: true });
    if (!Array.isArray(found)) throw failedSearchError(client, `${gmraw} after UID ${gmrawLo}`);
    for (const uid of found.filter((u) => u > gmrawLo)) {
      const ref = mailRef(address, uid);
      for (const atom of owners) {
        const known = state.matched[atom]?.mails.includes(ref) || state.handled[atom]?.some((h) => h.mail === ref);
        if (!known) add(atom, uid);
      }
    }
  }

  return {
    state: moved(noteMatches(state, matches, now), { uid_validity: box.uidValidity, through_uid: Math.max(through, at.through_uid), uid_marks: withMark(at, through, now) }),
    scanned,
  };
}
