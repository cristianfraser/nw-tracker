/**
 * Sending a mail stream's pending mails (`mailCursor.ts`) and deciding, per mail, whether the
 * server's answer is FINAL (the mail leaves pending) or not (it is sent again next run).
 *
 * - A mail that decodes to null is not a document of the kind: final, released.
 * - A mail whose decoder throws is kept, and is a step problem. An old mail of a first read
 *   (`PendingMail.old`) is kept too, but is the step's standing notice: it would fail every run. Where
 *   nothing is lost by it (`giveUpOnOld`: no money, no state of today) it is recorded once and released.
 * - Decoded mails become items (several mails may state one item: copies of a bill, of a receipt);
 *   an item's answer is the answer of each of its mails.
 * - **One envelope per send** (`perItem: false`): its answer is every item's answer — `applied` or
 *   `duplicate` without `retry` is final for all; `retry` keeps all; a request the server never
 *   answered (or refused) keeps all. A `conflict` rolls the whole envelope back, so the other items
 *   were never stored: with more than one item, each is sent again alone and judged alone — the
 *   conflicting one is final (reported as a step problem), the rest get their own answers.
 * - **One envelope per item** (`perItem: true`, oldest first): each judged alone. A pass that
 *   applied something sends the items answered `retry` once more (a store's order mail lets its
 *   courier's mail apply in the same run).
 * - A dry run sends nothing and releases nothing.
 */
import type { IngestResult } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure } from "../serverApi.js";
import { releasePendingMails, stalePendingProblem, type MailStreamRead, type PendingMail } from "./mailCursor.js";

export type ItemOutcome<T> =
  /** The server applied (or already had) it: its mails leave pending. */
  | { item: T; kind: "final"; result: IngestResult }
  /** The server refused it as a conflict: final, and a step problem. */
  | { item: T; kind: "conflict"; message: string }
  /** The server asked for it again (`retry`): kept. */
  | { item: T; kind: "retry"; result: IngestResult }
  /** The send failed (no answer, a refusal, a server error): kept, and a step problem. */
  | { item: T; kind: "failed"; message: string };

/** One envelope sent: its items and the server's answer (for the command's report). */
export type EnvelopeAnswer<T> = { items: T[]; result: IngestResult };

/** Send `items` in one envelope, each alone again when the envelope is a conflict. */
export async function sendSplittingConflicts<T>(
  items: readonly T[],
  send: (items: T[]) => Promise<IngestResult>
): Promise<{ outcomes: ItemOutcome<T>[]; answers: EnvelopeAnswer<T>[] }> {
  const outcomes: ItemOutcome<T>[] = [];
  const answers: EnvelopeAnswer<T>[] = [];
  const sendOne = async (batch: T[], split: boolean): Promise<void> => {
    let result: IngestResult;
    try {
      result = await send(batch);
    } catch (err) {
      const message = describeIngestFailure(err);
      for (const item of batch) outcomes.push({ item, kind: "failed", message });
      return;
    }
    if (result.status === "conflict" && split && batch.length > 1) {
      for (const item of batch) await sendOne([item], false);
      return;
    }
    answers.push({ items: batch, result });
    for (const item of batch) {
      if (result.status === "conflict") outcomes.push({ item, kind: "conflict", message: result.message ?? "conflict" });
      else if (result.retry) outcomes.push({ item, kind: "retry", result });
      else outcomes.push({ item, kind: "final", result });
    }
  };
  if (items.length > 0) await sendOne([...items], true);
  return { outcomes, answers };
}

/** Send each item alone, in order; the items answered `retry` once more after a pass that applied one. */
export async function sendEachItem<T>(
  items: readonly T[],
  send: (item: T) => Promise<IngestResult>
): Promise<{ outcomes: ItemOutcome<T>[]; answers: EnvelopeAnswer<T>[] }> {
  const answers: EnvelopeAnswer<T>[] = [];
  const pass = async (batch: readonly T[]): Promise<ItemOutcome<T>[]> => {
    const out: ItemOutcome<T>[] = [];
    for (const item of batch) {
      let result: IngestResult;
      try {
        result = await send(item);
      } catch (err) {
        out.push({ item, kind: "failed", message: describeIngestFailure(err) });
        continue;
      }
      answers.push({ items: [item], result });
      if (result.status === "conflict") out.push({ item, kind: "conflict", message: result.message ?? "conflict" });
      else if (result.retry) out.push({ item, kind: "retry", result });
      else out.push({ item, kind: "final", result });
    }
    return out;
  };
  const first = await pass(items);
  const retried = first.filter((o) => o.kind === "retry");
  if (retried.length === 0 || !first.some((o) => o.kind === "final")) return { outcomes: first, answers };
  const again = await pass(retried.map((o) => o.item));
  return { outcomes: [...first.filter((o) => o.kind !== "retry"), ...again], answers };
}

/** A pending mail of one of a command's streams. */
export type StreamMail<S> = { source: S; stream: string; label: string; pending: PendingMail };

/** What decoding a stream's pending mails gave: the items to send, with the mails each stands for. */
export type PendingItem<I> = { item: I; mails: StreamMail<unknown>[] };

export type PendingSendResult<I> = {
  outcomes: ItemOutcome<PendingItem<I>>[];
  answers: EnvelopeAnswer<PendingItem<I>>[];
  /** Step problems: undecodable mails, stale pending mails, conflicts, failed sends. */
  problems: string[];
  /** The mails whose decode threw, each with the error: still pending, and among `problems`. */
  undecodable: { mail: StreamMail<unknown>; error: string }[];
  /** With `giveUpOnOld`, the old mails given up on in this run, a line each: for the run's report, once. */
  givenUp: string[];
  /** Mails released (final answers, decoded to null, or given up on). */
  released: number;
};

/**
 * The common send of a mail stream command. `decode` reads one mail (null: not a document of this
 * kind; a throw: undecodable). `assemble` turns the decoded mails into the items to send (grouping
 * copies; a throw keeps every decoded mail pending, with the error as the problem). `send` is
 * absent on a dry run.
 */
export async function sendPendingMails<S, D, I>(opts: {
  reads: { label: string; read: MailStreamRead }[];
  mails: StreamMail<S>[];
  decode: (m: StreamMail<S>) => D | null;
  assemble: (decoded: { decoded: D; mail: StreamMail<S> }[]) => PendingItem<I>[];
  perItem: boolean;
  /** An old mail that does not read, or got no final answer by the pending limit, is released and listed in `givenUp`. */
  giveUpOnOld?: boolean;
  send: ((items: I[]) => Promise<IngestResult>) | null;
}): Promise<PendingSendResult<I>> {
  const problems: string[] = [];
  const undecodable: PendingSendResult<I>["undecodable"] = [];
  const release = new Map<string, Set<string>>();
  const releaseMail = (m: StreamMail<unknown>) => {
    if (!release.has(m.stream)) release.set(m.stream, new Set());
    release.get(m.stream)!.add(m.pending.id);
  };
  const readOf = new Map(opts.reads.map((r) => [r.read.stream, r.read]));
  const givenUp: string[] = [];
  const oldLines = new Map<MailStreamRead, string[]>();
  const decoded: { decoded: D; mail: StreamMail<S> }[] = [];
  for (const m of opts.mails) {
    try {
      const d = opts.decode(m);
      if (d == null) releaseMail(m);
      else decoded.push({ decoded: d, mail: m });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const line = `UNDECODABLE ${m.label} ${m.pending.mail.sent_at_chile} «${m.pending.mail.subject}»: ${error}`;
      undecodable.push({ mail: m, error });
      log(line);
      const read = m.pending.old ? readOf.get(m.stream) : undefined;
      if (m.pending.old && opts.giveUpOnOld) {
        givenUp.push(`${m.label} ${m.pending.mail.sent_at_chile.slice(0, 10)} «${m.pending.mail.subject}»: ${error}`);
        releaseMail(m);
      } else if (read) oldLines.set(read, [...(oldLines.get(read) ?? []), `${m.pending.mail.sent_at_chile.slice(0, 10)} «${m.pending.mail.subject}»: ${error}`]);
      else problems.push(line);
    }
  }
  let items: PendingItem<I>[] = [];
  try {
    items = opts.assemble(decoded);
  } catch (err) {
    const line = `${decoded.length} decoded mail(s) kept pending: ${err instanceof Error ? err.message : String(err)}`;
    log(line);
    problems.push(line);
  }
  let outcomes: ItemOutcome<PendingItem<I>>[] = [];
  let answers: EnvelopeAnswer<PendingItem<I>>[] = [];
  const send = opts.send;
  if (send && items.length > 0) {
    ({ outcomes, answers } = opts.perItem
      ? await sendEachItem(items, (it) => send([it.item]))
      : await sendSplittingConflicts(items, (batch) => send(batch.map((b) => b.item))));
    // One line per distinct message: a failed envelope fails each of its items with the same words.
    const lines = new Set<string>();
    for (const o of outcomes) {
      if (o.kind === "final" || o.kind === "conflict") for (const m of o.item.mails) releaseMail(m);
      if (o.kind === "conflict") lines.add(`CONFLICT: ${o.message}`);
      if (o.kind === "failed") lines.add(`FAILED: ${o.message}`);
    }
    problems.push(...lines);
  }
  if (opts.giveUpOnOld) {
    for (const m of opts.mails) {
      if (!m.pending.old || release.get(m.stream)?.has(m.pending.id) || !readOf.get(m.stream)?.stale.some((s) => s.id === m.pending.id)) continue;
      givenUp.push(`${m.label} ${m.pending.mail.sent_at_chile.slice(0, 10)} «${m.pending.mail.subject}»: no final answer from the server`);
      releaseMail(m);
    }
  }
  let released = 0;
  if (send) {
    for (const [stream, ids] of release) {
      releasePendingMails(stream, ids);
      released += ids.size;
    }
  }
  // A stale mail that got its final answer in this very run is no longer pending: not a problem.
  // (A dry run releases nothing, so it lists every stale mail.)
  const stale: string[] = [];
  for (const r of opts.reads) {
    for (const s of r.read.stale) {
      if (send && release.get(r.read.stream)?.has(s.id)) continue;
      if (s.old) {
        // One that does not decode is listed already.
        if (!undecodable.some((u) => u.mail.stream === r.read.stream && u.mail.pending.id === s.id)) {
          oldLines.set(r.read, [...(oldLines.get(r.read) ?? []), `${s.mail.sent_at_chile.slice(0, 10)} «${s.mail.subject}»: no final answer from the server`]);
        }
        continue;
      }
      stale.push(stalePendingProblem({ label: r.label, stream: r.read.stream }, s));
    }
  }
  if (send) for (const [read, lines] of oldLines) read.noteOld(lines);
  return { outcomes, answers, problems: [...stale, ...problems], undecodable, givenUp, released };
}

/** Items one per distinct key, each standing for every mail that decoded to it (the first mail's item). */
export function groupDecoded<S, D>(decoded: { decoded: D; mail: StreamMail<S> }[], key: (d: D) => string): PendingItem<D>[] {
  const byKey = new Map<string, PendingItem<D>>();
  for (const { decoded: d, mail } of decoded) {
    const k = key(d);
    const prev = byKey.get(k);
    if (prev) prev.mails.push(mail);
    else byKey.set(k, { item: d, mails: [mail] });
  }
  return [...byKey.values()];
}
