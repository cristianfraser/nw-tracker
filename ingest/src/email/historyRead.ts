/**
 * The first read of an inbox by a mail step (`firstRun.ts`), in pieces. Ten years of mail do not fit
 * in one step's time limit, so the history is read month by month, oldest first (a sale needs the
 * buy before it), and what is done is written after each month: a run that is cut short, or whose
 * time is up, is continued by the next one.
 *
 * - **Progress** (`cfraser/mail-first-read/<step>@<inbox>.json`) names the first month still to read.
 *   It never says the step completed: that is `firstRun.ts`'s mark or the stream's cursor, and the
 *   progress is deleted once one of them is written.
 * - **Every run lists the whole history again** (envelopes only) and leaves out what is done, so no
 *   mail can fall between two searches. A mail that arrived since the previous run is read whatever
 *   its date says. Another UIDVALIDITY starts over: reading twice writes nothing new.
 * - **The time** ({@link HistoryBudget}) is one for the whole command, looked at between months, and
 *   one month is always read, so every run advances.
 * - **A mail that fails by itself is set aside** (`….skipped.json`): the read goes on, the mail is
 *   tried again once a day, and it stands as a `mail-first-read-skipped` notice until it reads. A
 *   failure of the connection, the mailbox or this computer (a full disk) is no mail's: it is thrown.
 */
import fs from "node:fs";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { MAIL_STEP_TIMEOUT_MS } from "../runner/stepTimeouts.js";
import { isImapConnectionError, MailboxUnreadableError } from "./imapErrors.js";
import { mailSlug } from "./firstRun.js";

/** A first read's share of a mail step's time: the rest is for what the command does with the mails. */
export const HISTORY_READ_BUDGET_MS = MAIL_STEP_TIMEOUT_MS / 2;

/** Mails read and written at a time inside a month. */
const CHUNK = 100;

/** A mail set aside is tried again when its last try is this old, at most this many per read. */
const SKIPPED_RETRY_MS = 20 * 3_600_000;
const SKIPPED_RETRY_MAX = 25;

/** The time a command may spend on first reads, over all its streams and inboxes. */
export class HistoryBudget {
  private worked = false;
  constructor(private readonly spent: () => boolean) {}
  static ofMs(ms: number, now: () => number = Date.now): HistoryBudget {
    const until = now() + ms;
    return new HistoryBudget(() => now() >= until);
  }
  mayRead(): boolean {
    return !this.worked || !this.spent();
  }
  monthRead(): void {
    this.worked = true;
  }
}

/** Months of a first read: those done, of all. */
export type HistoryMonths = { done: number; total: number };

/** What a first read needs to know of a mail before it reads it. */
export type HistoryMail = { uid: number; messageId?: string; subject: string; date: Date };

const progressSchema = z
  .object({
    step: z.string(),
    inbox: z.string(),
    /** The day the history starts: fixed by the first run, so the count of months keeps its meaning. */
    from: z.string(),
    /** The first month still to read. */
    next_month: z.string().regex(/^\d{4}-\d{2}$/),
    uid_validity: z.string(),
    /** The mailbox's UIDNEXT when the last run looked: a mail from here on arrived later. */
    uid_next: z.number().int(),
  })
  .strict();
type Progress = z.infer<typeof progressSchema>;

const skippedSchema = z
  .object({
    step: z.string(),
    inbox: z.string(),
    mails: z.array(
      z
        .object({ uid: z.number().int(), uid_validity: z.string(), message_id: z.string().optional(), date: z.string(), subject: z.string(), error: z.string(), tried_at: z.string() })
        .strict()
    ),
  })
  .strict();
type SkippedMail = z.infer<typeof skippedSchema>["mails"][number];

const dir = (): string => path.join(resolveCfraserDir(), "mail-first-read");
const fileOf = (step: string, inbox: string, kind: "json" | "skipped.json"): string => path.join(dir(), `${mailSlug(step)}@${mailSlug(inbox)}.${kind}`);

function readOwn<T extends { step: string; inbox: string }>(file: string, schema: z.ZodType<T>, step: string, inbox: string): T | null {
  if (!fs.existsSync(file)) return null;
  const value = parseJsonWith(schema, fs.readFileSync(file, "utf8"), file);
  // Two addresses can slug alike: neither may take the other's.
  if (value.step !== step || value.inbox !== inbox) throw new Error(`${file} is of ${value.step} in ${value.inbox}, not ${step} in ${inbox}`);
  return value;
}

function write(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(value)}\n`);
}

const readProgress = (step: string, inbox: string): Progress | null => readOwn(fileOf(step, inbox, "json"), progressSchema, step, inbox);
const readSkipped = (step: string, inbox: string): SkippedMail[] => readOwn(fileOf(step, inbox, "skipped.json"), skippedSchema, step, inbox)?.mails ?? [];
/** Written empty too, once there was one: the step's notice is judged while the file is there, which is what ends it. */
const writeSkipped = (step: string, inbox: string, mails: SkippedMail[]): void => write(fileOf(step, inbox, "skipped.json"), { step, inbox, mails });

/** The step's completion is written: its progress says nothing any more. */
export function forgetHistoryProgress(step: string, inbox: string): void {
  fs.rmSync(fileOf(step, inbox, "json"), { force: true });
}

/** The step gives a notice for old mails not set aside here: from now on it judges that notice on every run, which is what ends it. */
export function keepJudgingSkippedMails(step: string, inbox: string): void {
  if (!fs.existsSync(fileOf(step, inbox, "skipped.json"))) writeSkipped(step, inbox, []);
}

/** One line per mail of `step` set aside in any of `inboxes`, or null when none ever was. */
export function skippedMailLines(step: string, inboxes: readonly string[]): string[] | null {
  if (!inboxes.some((inbox) => fs.existsSync(fileOf(step, inbox, "skipped.json")))) return null;
  return inboxes.flatMap((inbox) => readSkipped(step, inbox)).map((m) => `${m.date} «${m.subject}»: ${m.error}`);
}

const monthOf = (date: Date): string => date.toISOString().slice(0, 7);
const monthNumber = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const nextMonth = (month: string): string => {
  const n = monthNumber(month) + 1;
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
};
const monthsBetween = (from: string, to: string): number => monthNumber(to) - monthNumber(from);

/** The months of a history of `days` that ends today. */
export function historyMonths(days: number, now: Date): number {
  return monthsBetween(monthOf(new Date(now.getTime() - days * 86_400_000)), monthOf(now)) + 1;
}

/**
 * Whether an error is one mail's own. A connection that dropped can also end a fetch short without an
 * error of its own, which reads as a mail that is not there: that one is thrown as the connection's.
 */
function rethrowUnlessOneMails(client: ImapFlow, err: unknown): string {
  if (isImapConnectionError(err) || err instanceof MailboxUnreadableError) throw err;
  if (client.usable === false) throw Object.assign(new Error("the connection was lost during a first read", { cause: err }), { code: "NoConnection" });
  if (typeof (err as { syscall?: unknown } | null)?.syscall === "string") throw err;
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Read an inbox's history from where the last run stopped, until it is done or the time is up.
 * `read` writes what it reads before it returns (it may be handed a mail twice). `finished`: every
 * month is read, and the caller writes the step's completion, then calls {@link forgetHistoryProgress}.
 */
export async function readHistory<M extends HistoryMail>(o: {
  client: ImapFlow;
  step: string;
  inbox: string;
  label: string;
  /** How far back a history starts when none is under way (`mailReadWindowDays`). */
  days: number;
  now: Date;
  budget: HistoryBudget;
  /** Off on a dry run: nothing is remembered. */
  persist: boolean;
  /** The open mailbox's generation and UIDNEXT, taken before anything is listed. */
  box: { uidValidity: string; uidNext: number };
  /** The history's mails the step takes, by their envelopes, arrived from `since`. */
  list: (since: Date) => Promise<M[]>;
  read: (mails: M[]) => Promise<void>;
}): Promise<HistoryMonths & { finished: boolean; listed: M[] }> {
  const stored = readProgress(o.step, o.inbox);
  const progress = stored?.uid_validity === o.box.uidValidity ? stored : null;
  const from = progress?.from ?? new Date(o.now.getTime() - o.days * 86_400_000).toISOString().slice(0, 10);
  const last = monthOf(o.now);
  const total = monthsBetween(from.slice(0, 7), last) + 1;
  let next = progress?.next_month ?? from.slice(0, 7);
  const done = (): number => Math.min(total, monthsBetween(from.slice(0, 7), next));
  if (!o.budget.mayRead()) return { done: done(), total, finished: false, listed: [] };

  const listed = (await o.list(new Date(`${from}T00:00:00Z`))).filter((m) => m.date.toISOString().slice(0, 10) >= from);
  if (o.client.usable === false) rethrowUnlessOneMails(o.client, new Error("the list ended short"));
  const byMonth = new Map<string, M[]>();
  for (const mail of listed) {
    let month = monthOf(mail.date);
    // A mail dated in the future is today's.
    if (month > last) month = last;
    if (month < next) {
      if (progress !== null && mail.uid < progress.uid_next) continue;
      month = next < last ? next : last;
    }
    byMonth.set(month, [...(byMonth.get(month) ?? []), mail]);
  }

  const setAside = (mail: M, error: string): void => {
    log(`e-mail: ${o.label} — first read: «${mail.subject}» of ${mail.date.toISOString().slice(0, 10)} set aside: ${error}`);
    if (!o.persist) return;
    const kept = readSkipped(o.step, o.inbox).filter((s) => s.uid !== mail.uid || s.uid_validity !== o.box.uidValidity);
    writeSkipped(o.step, o.inbox, [
      ...kept,
      {
        uid: mail.uid,
        uid_validity: o.box.uidValidity,
        ...(mail.messageId ? { message_id: mail.messageId } : {}),
        date: mail.date.toISOString().slice(0, 10),
        subject: mail.subject.slice(0, 120),
        error,
        tried_at: o.now.toISOString(),
      },
    ]);
  };
  const readChunk = async (mails: M[]): Promise<void> => {
    try {
      return await o.read(mails);
    } catch (err) {
      const error = rethrowUnlessOneMails(o.client, err);
      if (mails.length === 1) return setAside(mails[0]!, error);
    }
    for (const mail of mails) await readChunk([mail]);
  };

  let finished = true;
  for (const [month, mails] of [...byMonth].sort(([a], [b]) => a.localeCompare(b))) {
    if (!o.budget.mayRead()) {
      finished = false;
      next = month;
      break;
    }
    for (let i = 0; i < mails.length; i += CHUNK) await readChunk(mails.slice(i, i + CHUNK));
    o.budget.monthRead();
    next = nextMonth(month);
    if (o.persist) {
      write(fileOf(o.step, o.inbox, "json"), { step: o.step, inbox: o.inbox, from, next_month: next, uid_validity: o.box.uidValidity, uid_next: o.box.uidNext } satisfies Progress);
    }
  }
  if (finished) next = nextMonth(last);
  log(`e-mail: ${o.label} — first read: ${done()} of ${total} months done${finished ? "" : "; the next run goes on from there"}`);
  return { done: done(), total, finished, listed };
}

/**
 * Try the mails set aside again, each once a day: a corrected parser or a missing setting reads them,
 * and one that reads leaves the list. `read` gets the mail's UID now (its Message-ID finds it after a
 * new UIDVALIDITY) and throws while it cannot be read.
 */
export async function retrySkippedMails(o: {
  client: ImapFlow;
  step: string;
  inbox: string;
  now: Date;
  /** The open mailbox's; asked only when a mail is due. */
  uidValidity: () => string;
  read: (uid: number) => Promise<void>;
}): Promise<void> {
  const due = readSkipped(o.step, o.inbox)
    .filter((m) => o.now.getTime() - Date.parse(m.tried_at) >= SKIPPED_RETRY_MS)
    .sort((a, b) => a.tried_at.localeCompare(b.tried_at))
    .slice(0, SKIPPED_RETRY_MAX);
  for (const mail of due) {
    const others = (): SkippedMail[] => readSkipped(o.step, o.inbox).filter((m) => m.uid !== mail.uid || m.uid_validity !== mail.uid_validity);
    let uid: number | undefined = mail.uid;
    if (mail.uid_validity !== o.uidValidity()) {
      const found = mail.message_id ? await o.client.search({ header: { "message-id": mail.message_id } }, { uid: true }) : [];
      if (!Array.isArray(found)) throw new MailboxUnreadableError("the search for a mail set aside failed");
      uid = found[0];
    }
    try {
      if (uid === undefined) log(`e-mail: ${o.step} — «${mail.subject}» of ${mail.date} was set aside and is no longer in the mailbox`);
      else await o.read(uid);
      writeSkipped(o.step, o.inbox, others());
    } catch (err) {
      const error = rethrowUnlessOneMails(o.client, err);
      writeSkipped(o.step, o.inbox, [...others(), { ...mail, error, tried_at: o.now.toISOString() }]);
    }
  }
}
