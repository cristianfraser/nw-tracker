/**
 * The raw answers of a source read over an API, kept as received: `cfraser/<source>-readings/
 * <kind>-<instant>.jsonl`, one file per reading (`_002` after the instant: a second one of the same millisecond). The first line says what it is and when it was fetched,
 * and each other line is one answer: the request's name, its variables and the response's body.
 *
 * An answer is appended before anything reads it, and what the parser gets is the line read back. So a
 * parser that throws leaves the answer on disk, and a reading taken from its file (`--stored`: after a
 * parser fix, or in a document replay) goes the same way as a live one.
 *
 * Only a name, its variables and a body go in: never an address, a header, a cookie or a token. What names
 * the requests is code (`fintual/readings.ts`, `account.ts`, `home.ts`), so no sign-in is ever one. A token or a
 * link inside a body is masked all the same, before the parser gets it: these files leave the machine in a backup.
 */
import fs from "node:fs";
import path from "node:path";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { planSnapshotRetention } from "nw-tracker-contracts/formats/snapshotRetention";
import { z } from "zod";
import { log } from "./log.js";
import { AnswerNotKeptError, createFirstFreeAnswerFile, nthInName, resolveReadingsDir } from "./paths.js";
import { redactUrlsIn } from "./redactUrl.js";
import { maskTokens } from "./trace.js";

export type ReadingKind = {
  source: string;
  /** Opens the file's name. */
  kind: string;
  /** `daily`: the newest of each day for a month, then of each month. `newest`: so many files. */
  keep: "all" | "daily" | { newest: number };
};

export type Variables = Record<string, string | number>;

const DAILY_DAYS = 30;

const headerSchema = z.object({ source: z.string(), kind: z.string(), fetched_at: z.iso.datetime() });
const answerSchema = z.object({ request: z.string(), variables: z.record(z.string(), z.union([z.string(), z.number()])), body: z.unknown() });
type Answer = z.infer<typeof answerSchema>;

/** A response's body with the tokens and links in it masked. */
export function withoutSecrets(body: unknown): unknown {
  // json-ok: the value this function just stringified
  return JSON.parse(redactUrlsIn(maskTokens(JSON.stringify(body ?? null)))) as unknown;
}

const keyOf = (request: string, variables: Variables) => JSON.stringify([request, variables]);

/** The file holds no answer to a request: its fetch ended before that one. */
export class NotStoredError extends Error {}

/** Asks one request of a reading: a live one fetches and stores the answer, a stored one looks it up. */
export type Ask = (request: string, variables: Variables, fetchBody: () => Promise<unknown>) => Promise<unknown>;

const instantInName = (at: Date) => at.toISOString().replace(/[:.]/g, "-");
const NAME_RE = /^(.+)-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:_(\d{3}))?\.jsonl$/;

/** When a reading was fetched, as its file's name says; null for a name that is no reading's. */
export function readingInstant(name: string): Date | null {
  const m = NAME_RE.exec(name);
  return m && new Date(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}.${m[8]}Z`);
}

/** When a source last answered a read that was kept, of any kind but `except`; null when none is on file. */
export function lastReadingAt(source: string, except?: string): Date | null {
  const dir = resolveReadingsDir(source);
  const instants = fs.existsSync(dir) ? fs.readdirSync(dir).flatMap((name) => (NAME_RE.exec(name)?.[1] === except ? [] : (readingInstant(name)?.getTime() ?? []))) : [];
  return instants.length === 0 ? null : new Date(Math.max(...instants));
}

/** The files of one kind, oldest first. */
function filesOf({ source, kind }: ReadingKind): string[] {
  const dir = resolveReadingsDir(source);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => NAME_RE.exec(name)?.[1] === kind).sort();
}

export class RawReading {
  private readonly answers = new Map<string, unknown[]>();
  /** Why an answer could not be kept: none is added after it, behind a line it may have left half written. */
  private notKept: AnswerNotKeptError | null = null;

  private constructor(
    /** A live reading's is settled when its first answer creates the file. */
    public file: string,
    readonly at: Date,
    answers: readonly Answer[],
    /** A live reading's header, until the first answer creates the file. */
    private header: string | null,
    private readonly live: boolean
  ) {
    for (const a of answers) this.remember(a);
  }

  private remember({ request, variables, body }: Answer): void {
    const key = keyOf(request, variables);
    this.answers.set(key, [...(this.answers.get(key) ?? []), body]);
  }

  static live({ source, kind }: ReadingKind, at: Date): RawReading {
    const file = path.join(resolveReadingsDir(source), `${kind}-${instantInName(at)}.jsonl`);
    return new RawReading(file, at, [], JSON.stringify({ source, kind, fetched_at: at.toISOString() }), true);
  }

  static fromFile(file: string): RawReading {
    // Each line ends in a newline: what follows the last one is an answer a stopped process left half written.
    const [header, ...lines] = fs.readFileSync(file, "utf8").split("\n").slice(0, -1);
    const name = path.basename(file);
    const { fetched_at } = parseJsonWith(headerSchema, header ?? "", name);
    return new RawReading(file, new Date(fetched_at), lines.map((l) => parseJsonWith(answerSchema, l, name)), null, false);
  }

  /** Keeps an answer that arrived and returns it as the file has it. */
  store(request: string, variables: Variables, body: unknown): unknown {
    if (!this.live) throw new Error(`${path.basename(this.file)} is a stored reading: nothing is added to it`);
    if (this.notKept) throw this.notKept;
    const line = JSON.stringify({ request, variables, body: withoutSecrets(body) });
    try {
      if (this.header !== null) {
        const stem = this.file.slice(0, -".jsonl".length);
        this.file = createFirstFreeAnswerFile((n) => `${stem}${nthInName(n)}.jsonl`, `${this.header}\n${line}\n`);
        this.header = null;
      } else fs.appendFileSync(this.file, `${line}\n`);
    } catch (err) {
      this.notKept = err instanceof AnswerNotKeptError ? err : new AnswerNotKeptError(this.file, err);
      throw this.notKept;
    }
    const answer = parseJsonWith(answerSchema, line, path.basename(this.file));
    this.remember(answer);
    return answer.body;
  }

  /** Every answer to a request, in the order they arrived. */
  all(request: string, variables: Variables = {}): readonly unknown[] {
    return this.answers.get(keyOf(request, variables)) ?? [];
  }

  readonly ask: Ask = async (request, variables, fetchBody) => {
    if (this.live) return this.store(request, variables, await fetchBody());
    const found = this.all(request, variables);
    if (found.length === 0) throw new NotStoredError(`${path.basename(this.file)} holds no answer to ${request} ${JSON.stringify(variables)}`);
    return found.at(-1);
  };
}

/** The stored readings of one kind, newest first. */
export function* storedReadings(kind: ReadingKind): Generator<RawReading> {
  for (const name of filesOf(kind).reverse()) {
    const file = path.join(resolveReadingsDir(kind.source), name);
    // A power cut can leave the name without its bytes: there is no answer in it, and the others stand.
    if (fs.statSync(file).size === 0) log(`${name} is empty: left out`);
    else yield RawReading.fromFile(file);
  }
}

/** Deletes what `keep` no longer holds. Called once the server took the newest, so what goes was not the last one it can be sent. `inUse`: names to leave all the same. */
export function pruneReadings(kind: ReadingKind, now: Date, inUse: ReadonlySet<string> = new Set()): void {
  if (kind.keep === "all") return;
  const names = filesOf(kind);
  let gone: string[];
  if (kind.keep === "daily") {
    // Its retention is the snapshots', which reads the instant from the name.
    const asSnapshot = (name: string) => name.replace(NAME_RE, "$2$3$4-$5$6$7-$8_$9");
    const pruned = new Set(planSnapshotRetention(names.map(asSnapshot), now.toISOString().slice(0, 10), DAILY_DAYS).prune);
    gone = names.filter((name) => pruned.has(asSnapshot(name)));
  } else gone = names.slice(0, -kind.keep.newest);
  for (const name of gone) if (!inUse.has(name)) fs.rmSync(path.join(resolveReadingsDir(kind.source), name), { force: true });
}

export type Read<T> = { value: T; read_at: string };

/**
 * One reading through its file. `stored`: the newest file that holds every answer `read` asks for, or null
 * when none does; its `read_at` is when it was fetched. An answer that does not parse throws either way.
 */
export async function readThroughFile<T>(kind: ReadingKind, stored: boolean, read: (ask: Ask) => Promise<T>): Promise<Read<T> | null> {
  if (!stored) {
    const reading = RawReading.live(kind, new Date());
    return { value: await read(reading.ask), read_at: reading.at.toISOString() };
  }
  for (const reading of storedReadings(kind)) {
    try {
      return { value: await read(reading.ask), read_at: reading.at.toISOString() };
    } catch (err) {
      if (!(err instanceof NotStoredError)) throw err;
    }
  }
  return null;
}
