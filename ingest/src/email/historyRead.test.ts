import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fetchBrokerEmails, resolveBrokerEmailStatePath } from "./fetch.js";
import { BROKER_MAIL_STEP, mailStepCompleted } from "./firstRun.js";
import { HistoryBudget, skippedMailLines } from "./historyRead.js";
import { MailSession } from "./imapSession.js";
import { listPendingMails, readMailCursor, readMailStream, type MailStreamSpec } from "./mailCursor.js";
import { DEFAULT_MAIL_WINDOW_DAYS, fetchMailDocuments, type MailSource } from "./mailFetcher.js";
import { groupDecoded, sendPendingMails } from "./pendingSend.js";
import { STEP_RESULT_ENV } from "../stepResult.js";

type Mail = { uid: number; date: string; id?: string; from?: string | null };
const INBOX = { address: "me@x.cl", first: true };

/** A mailbox that honours the dates and UIDs asked for, and notes the mails whose bodies were read. */
function mailbox(mails: Mail[], opts: { uidValidity?: bigint; onBody?: (uid: number, client: { usable: boolean }) => void } = {}) {
  const since: Date[] = [];
  const bodies: number[] = [];
  const connect = async (): Promise<ImapFlow> => {
    const client = {
      usable: true,
      mailbox: { uidValidity: opts.uidValidity ?? 7n, uidNext: Math.max(0, ...mails.map((m) => m.uid)) + 1 },
      logout: async () => undefined,
      list: async () => [{ specialUse: "\\All", path: "All Mail" }],
      getMailboxLock: async () => ({ release: () => undefined }),
      async search(q: { since?: Date; uid?: string; header?: Record<string, string> }) {
        if (q.header) return mails.filter((m) => `<${m.id ?? m.uid}@x>` === q.header!["message-id"]).map((m) => m.uid);
        if (q.since) since.push(q.since);
        const from = Number(q.uid?.split(":")[0] ?? 1);
        return mails.filter((m) => m.uid >= from && (!q.since || new Date(m.date) >= q.since)).map((m) => m.uid);
      },
      fetch: async function* (uids: number[], query: { source?: boolean; bodyParts?: string[] }) {
        for (const m of mails.filter((x) => uids.includes(x.uid))) {
          if (query.source || query.bodyParts) {
            opts.onBody?.(m.uid, client);
            bodies.push(m.uid);
          }
          yield {
            uid: m.uid,
            envelope: { subject: `mail ${m.uid}`, date: new Date(`${m.date}T15:00:00Z`), messageId: `<${m.id ?? m.uid}@x>`, from: m.from === null ? [] : [{ address: m.from ?? "hola@fintual.com" }] },
            ...(query.source ? { source: Buffer.from(`Content-Type: text/plain\r\n\r\nbody ${m.uid}`), bodyStructure: { type: "text/plain", part: "1" } } : {}),
            ...(query.bodyParts ? { bodyParts: new Map([["text", Buffer.from("texto")]]) } : {}),
          };
        }
      },
    };
    return client as unknown as ImapFlow;
  };
  return { connect, since, bodies };
}

/** A session whose first reads stop after `months` months. */
const session = (box: { connect: () => Promise<ImapFlow> }, months = Infinity, delaysMs = [0, 0]) => {
  let left = months;
  return new MailSession({ inboxes: [{ address: INBOX.address, connect: box.connect }], sleep: async () => undefined, delaysMs, historyBudget: new HistoryBudget(() => --left <= 0) });
};

const NOW = new Date("2026-03-31T15:00:00Z");
const SPEC: MailStreamSpec = { from: "a@x.cl", label: "bills", wantSubject: () => true, dir: "history-test", stream: "test/history", bootstrapDays: 45, fullHistoryDays: 200 };
const read = (s: MailSession, opts: { now?: Date; dryRun?: boolean; spec?: MailStreamSpec } = {}) => {
  const now = opts.now ?? NOW;
  return readMailStream(s, opts.spec ?? SPEC, { dryRun: opts.dryRun ?? false, now, todayYmd: now.toISOString().slice(0, 10) });
};
const MONTHLY: Mail[] = [
  { uid: 1, date: "2025-10-05" },
  { uid: 2, date: "2025-11-05" },
  { uid: 3, date: "2025-12-05" },
  { uid: 4, date: "2026-02-05" },
  { uid: 5, date: "2026-03-05" },
];
const pending = () => listPendingMails(SPEC.stream).map((p) => p.id);

describe("a first read made over several runs", () => {
  let root: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "history-read-"));
    process.env.CFRASER_CSV_DIR = root;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  });

  it("a stream goes on at the month after the last one read, then reads only what is new", async () => {
    const box = mailbox(MONTHLY);
    const first = session(box, 2);
    await read(first);
    expect(box.bodies).toEqual([1, 2]);
    expect(pending()).toEqual(["<1@x>", "<2@x>"]);
    expect(readMailCursor(SPEC.stream, INBOX)).toBeNull();
    // From September 2025 (200 days) to March 2026 are seven months; November is the third.
    expect(first.firstRead()).toEqual({ done: 3, total: 7 });

    const second = session(box);
    await read(second);
    expect(box.bodies).toEqual([1, 2, 3, 4, 5]);
    expect(second.firstRead()).toEqual({ done: 7, total: 7 });
    expect(readMailCursor(SPEC.stream, INBOX)).toMatchObject({ last_uid: 5 });
    expect(fs.readdirSync(path.join(root, "mail-first-read"))).toEqual([]);

    const later = session(box);
    expect((await read(later)).fresh).toBe(0);
    expect(later.firstRead()).toBeNull();
    expect(box.since.at(-1)!.getTime()).toBeGreaterThan(new Date("2026-03-01").getTime());
  });

  it("a killed run keeps the months it had read, and the month cut short is read again whole", async () => {
    const box = mailbox(MONTHLY, {
      onBody: (uid) => {
        if (uid === 3) throw Object.assign(new Error("full"), { code: "ENOSPC", syscall: "write" });
      },
    });
    await expect(read(session(box))).rejects.toThrow("full");
    const next = mailbox(MONTHLY);
    await read(session(next));
    expect(next.bodies).toEqual([3, 4, 5]);
  });

  it("a mail that arrives between two runs is read, though its month is done", async () => {
    await read(session(mailbox(MONTHLY), 2));
    const box = mailbox([...MONTHLY, { uid: 6, date: "2025-10-20" }]);
    await read(session(box));
    expect(box.bodies.sort()).toEqual([3, 4, 5, 6]);
  });

  it("another UIDVALIDITY starts over and stages nothing twice", async () => {
    await read(session(mailbox(MONTHLY), 2));
    const staged = listPendingMails(SPEC.stream)[0]!.staged_at;
    await read(session(mailbox(MONTHLY.map((m) => ({ ...m, uid: m.uid + 10, id: String(m.uid) })), { uidValidity: 8n })), { now: new Date("2026-03-31T16:00:00Z") });
    expect(pending()).toEqual(["<1@x>", "<2@x>", "<3@x>", "<4@x>", "<5@x>"]);
    expect(listPendingMails(SPEC.stream)[0]!.staged_at).toBe(staged);
  });

  it("a connection lost midway goes on in the same run, and counts every mail once", async () => {
    let dropped = false;
    const box = mailbox(MONTHLY, {
      onBody: (uid, client) => {
        if (uid !== 3 || dropped) return;
        dropped = true;
        client.usable = false;
        throw Object.assign(new Error("lost"), { code: "NoConnection" });
      },
    });
    expect((await read(session(box))).fresh).toBe(5);
    expect(box.bodies).toEqual([1, 2, 3, 4, 5]);
    expect(skippedMailLines(SPEC.stream, [INBOX.address])).toBeNull();
  });

  it("the streams of one command share the time: one past it waits, and nothing of it is lost", async () => {
    const box = mailbox(MONTHLY);
    const other: MailStreamSpec = { ...SPEC, stream: "test/other", dir: "history-other" };
    const s = session(box, 1);
    await read(s);
    await read(s, { spec: other });
    expect(listPendingMails(other.stream)).toEqual([]);
    // Two of fourteen months: one of the seven the mailbox has.
    expect(s.firstRead()).toEqual({ done: 1, total: 7 });
    const next = session(box);
    await read(next);
    await read(next, { spec: other });
    expect(listPendingMails(other.stream)).toHaveLength(5);
    expect(next.firstRead()).toEqual({ done: 7, total: 7 });
  });

  it("a dry run remembers nothing", async () => {
    await read(session(mailbox(MONTHLY), 2), { dryRun: true });
    expect(fs.existsSync(path.join(root, "mail-first-read"))).toBe(false);
    expect(pending()).toEqual([]);
  });

  it("a mail that always fails is set aside, tried again a day later and dropped once it reads", async () => {
    let broken = true;
    const box = mailbox(MONTHLY, {
      onBody: (uid) => {
        if (uid === 2 && broken) throw new Error("a body nothing reads");
      },
    });
    await read(session(box));
    expect(readMailCursor(SPEC.stream, INBOX)).not.toBeNull();
    expect(pending()).toEqual(["<1@x>", "<3@x>", "<4@x>", "<5@x>"]);
    expect(skippedMailLines(SPEC.stream, [INBOX.address])).toEqual(["2025-11-05 «mail 2»: a body nothing reads"]);

    await read(session(box), { now: new Date("2026-04-01T15:00:00Z") });
    expect(skippedMailLines(SPEC.stream, [INBOX.address])).toHaveLength(1);
    broken = false;
    await read(session(box), { now: new Date("2026-04-01T16:00:00Z") });
    expect(pending()).toHaveLength(4);
    await read(session(box), { now: new Date("2026-04-02T15:00:00Z") });
    expect(pending()).toHaveLength(5);
    expect(skippedMailLines(SPEC.stream, [INBOX.address])).toEqual([]);
  });

  it("an old mail no decoder reads is a standing notice, never the step's problem; a recent one is", async () => {
    const s = session(mailbox(MONTHLY));
    const r = await read(s);
    const sent = await sendPendingMails({
      reads: [{ label: SPEC.label, read: r }],
      mails: r.pending.map((p) => ({ source: null, stream: SPEC.stream, label: SPEC.label, pending: p })),
      decode: (): string => {
        throw new Error("no amount");
      },
      assemble: (d) => groupDecoded(d, (x: string) => x),
      perItem: true,
      send: async () => {
        throw new Error("nothing decodes, so nothing is sent");
      },
    });
    expect(sent.problems).toEqual([expect.stringContaining("mail 5")]);
    const file = path.join(root, "result.json");
    s.report({ [STEP_RESULT_ENV]: file });
    const reported = fs.readFileSync(file, "utf8");
    expect(reported).toContain("ingest-notice:mail-first-read-skipped:test-history");
    expect(reported).toContain("4 old mail(s) could not be read");
    expect(reported).toContain('"first_read":{"done":7,"total":7}');
    expect(pending()).toHaveLength(5);

    // Once none is left, the next run judges the notice again, which ends it.
    const later = session(mailbox(MONTHLY));
    await read(later);
    fs.rmSync(file);
    later.report({ [STEP_RESULT_ENV]: file });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).keyed_notices).toMatchObject({ families: ["mail-first-read-skipped"], notices: [] });
  });

  it("a stream that gives up on old mail lists each once and lets it go; a recent one stays, and is the step's problem", async () => {
    const run = async () => {
      const s = session(mailbox(MONTHLY));
      const r = await read(s);
      const sent = await sendPendingMails({
        reads: [{ label: SPEC.label, read: r }],
        mails: r.pending.map((p) => ({ source: null, stream: SPEC.stream, label: SPEC.label, pending: p })),
        decode: (): string => {
          throw new Error("no amount");
        },
        assemble: (d) => groupDecoded(d, (x: string) => x),
        perItem: true,
        giveUpOnOld: true,
        send: async () => {
          throw new Error("nothing decodes, so nothing is sent");
        },
      });
      return { givenUp: sent.givenUp.length, problems: sent.problems.length, pending: pending() };
    };
    expect(await run()).toEqual({ givenUp: 4, problems: 1, pending: ["<5@x>"] });
    expect(await run()).toEqual({ givenUp: 0, problems: 1, pending: ["<5@x>"] });
  });

  it("documents: a poisoned mail does not keep the step from completing, and what is on file is not written twice", async () => {
    const written: number[] = [];
    const source: MailSource = {
      label: "docs",
      ledger: "santander",
      query: { from: "a@x.cl" },
      kindOf: () => "statement",
      documents: (mail) => [{ key: mail.mailKey, file: mail.messageId, write: async () => {
        if (mail.uid === 2) throw new Error("not a PDF");
        written.push(mail.uid);
        return { written: true };
      } }],
    };
    const year = new Date().getUTCFullYear();
    const box = mailbox([{ uid: 1, date: `${year - 3}-01-05` }, { uid: 2, date: `${year - 2}-01-05` }, { uid: 3, date: `${year - 1}-01-05` }]);
    const inboxes = [INBOX.address];
    await fetchMailDocuments(session(box, 1), source, { step: "docs" });
    expect(written).toEqual([1]);
    expect(mailStepCompleted("docs", INBOX.address, inboxes)).toBe(false);
    const result = await fetchMailDocuments(session(box), source, { step: "docs" });
    expect(result.errors).toEqual([]);
    expect(written).toEqual([1, 3]);
    expect(mailStepCompleted("docs", INBOX.address, inboxes)).toBe(true);
    expect(skippedMailLines("docs", inboxes)).toHaveLength(1);
  });

  it("documents: a source with one sender address leaves a mail that only names it", async () => {
    const seen: number[] = [];
    const source: MailSource = {
      label: "docs",
      ledger: "santander",
      query: { from: "a@x.cl" },
      senderAddress: "a@x.cl",
      kindOf: () => "statement",
      documents: (mail) => (seen.push(mail.uid), []),
    };
    const year = new Date().getUTCFullYear();
    const box = mailbox([{ uid: 1, date: `${year - 1}-01-05`, from: "A@x.cl" }, { uid: 2, date: `${year - 1}-01-06`, from: "other@y.cl" }, { uid: 3, date: `${year - 1}-01-07`, from: null }]);
    await fetchMailDocuments(session(box), source, { step: "docs" });
    expect(seen).toEqual([1]);
  });

  it("broker mail: read in pieces, a mail without a sender set aside, the watermark written at the end", async () => {
    const box = mailbox([{ uid: 1, date: "2025-01-05" }, { uid: 2, date: "2025-02-05", from: null }, { uid: 3, date: "2025-03-05" }]);
    const state = path.join(root, "broker-emails");
    const scans = () => (fs.existsSync(state) ? fs.readdirSync(state).filter((f) => f.startsWith("scan-")) : []);
    await fetchBrokerEmails(session(box, 1));
    expect(scans()).toHaveLength(1);
    expect(mailStepCompleted(BROKER_MAIL_STEP, INBOX.address, [INBOX.address])).toBe(false);
    const end = session(box);
    await fetchBrokerEmails(end);
    expect(scans()).toHaveLength(2);
    expect(mailStepCompleted(BROKER_MAIL_STEP, INBOX.address, [INBOX.address])).toBe(true);
    expect(end.firstRead()!.done).toBe(end.firstRead()!.total);
    await fetchBrokerEmails(session(box));
    expect(box.since.at(-1)!.getTime()).toBeGreaterThan(new Date("2025-03-01").getTime());
    expect(scans()).toHaveLength(2);
  });

  it("an installation older than the marks: its document and broker steps keep their normal windows", async () => {
    fs.writeFileSync(path.join(root, ".scraper-documents.json"), "{}");
    const old = new Date();
    old.setUTCFullYear(old.getUTCFullYear() - 2);
    const box = mailbox([{ uid: 1, date: old.toISOString().slice(0, 10) }]);
    const source: MailSource = { label: "docs", ledger: "santander", query: { from: "a@x.cl" }, kindOf: () => "statement", documents: () => [] };
    const docs = session(box);
    await fetchMailDocuments(docs, source, { step: "santander-docs" });
    const daysBack = () => (Date.now() - box.since.at(-1)!.getTime()) / 86_400_000;
    expect(daysBack()).toBeLessThan(DEFAULT_MAIL_WINDOW_DAYS + 3);
    expect(docs.firstRead()).toBeNull();

    // The broker reader's own state is enough, too.
    fs.rmSync(path.join(root, "mail-cursor"), { recursive: true, force: true });
    fs.rmSync(path.join(root, ".scraper-documents.json"));
    fs.writeFileSync(resolveBrokerEmailStatePath(), JSON.stringify({ last_seen_at: new Date(Date.now() - 86_400_000).toISOString(), updated_at: "x" }));
    const broker = session(box);
    await fetchBrokerEmails(broker);
    expect(daysBack()).toBeLessThan(5);
    expect(broker.firstRead()).toBeNull();
    expect(box.bodies).toEqual([]);
    expect(fs.existsSync(path.join(root, "mail-first-read"))).toBe(false);
  });

  it("the whole history read by hand completes a first read under way, and leaves no progress behind", async () => {
    const source: MailSource = { label: "docs", ledger: "santander", query: { from: "a@x.cl" }, kindOf: () => "statement", documents: () => [] };
    const box = mailbox([{ uid: 1, date: "2024-01-05" }, { uid: 2, date: "2025-01-05" }]);
    await fetchMailDocuments(session(box, 1), source, { step: "docs" });
    expect(fs.readdirSync(path.join(root, "mail-first-read"))).toHaveLength(1);
    await fetchMailDocuments(session(box), source, { step: "docs", allHistory: true });
    expect(mailStepCompleted("docs", INBOX.address, [INBOX.address])).toBe(true);
    expect(fs.readdirSync(path.join(root, "mail-first-read"))).toEqual([]);
  });

  it("a stream that has a cursor never reads its history", async () => {
    fs.mkdirSync(path.join(root, "mail-cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "mail-cursor", "test-history@me-x-cl.json"),
      JSON.stringify({ inbox: INBOX.address, uid_validity: "7", last_uid: 5, recheck_from: 5, seen: [], searched_at: NOW.toISOString() })
    );
    const box = mailbox(MONTHLY);
    const s = session(box);
    expect((await read(s)).fresh).toBe(0);
    expect(box.bodies).toEqual([]);
    expect(s.firstRead()).toBeNull();
  });
});
