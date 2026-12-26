import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import type { IngestResult } from "nw-tracker-contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MailSession } from "./imapSession.js";
import {
  assertDistinctStreams,
  listPendingMails,
  listPendingStreams,
  newUidsSinceCursor,
  readMailCursor,
  readMailStream,
  releasedByHandLogFile,
  releasePendingMailByHand,
  type MailStreamSpec,
} from "./mailCursor.js";
import { PENDING_LIMIT_DAYS } from "../pendingLimit.js";
import { groupDecoded, sendPendingMails, type StreamMail } from "./pendingSend.js";

type FakeMail = { uid: number; messageId: string; subject: string; date: string; body: string };

/**
 * A fake All Mail: `search` answers a UID range (`n:*`, IMAP's rule: past the end it still returns
 * the last message) or, without one, every mail (a window read); `indexed` hides mails from the
 * search (Gmail's index lag) while they are in the mailbox.
 */
function fakeMailbox(mails: FakeMail[], opts: { uidValidity?: bigint; failSearch?: boolean; hidden?: number[]; noUidNext?: boolean } = {}) {
  const searches: Record<string, unknown>[] = [];
  let lists = 0;
  const maxUid = Math.max(0, ...mails.map((m) => m.uid));
  const client = {
    usable: true,
    mailbox: { uidValidity: opts.uidValidity ?? 7n, uidNext: opts.noUidNext ? undefined : maxUid + 1 },
    logout: async () => undefined,
    list: async () => {
      lists++;
      return [{ specialUse: "\\All", path: "All Mail" }];
    },
    getMailboxLock: async () => ({ release: () => undefined }),
    async search(query: Record<string, unknown>) {
      searches.push(query);
      if (opts.failSearch) return false;
      const visible = mails.filter((m) => !(opts.hidden ?? []).includes(m.uid)).map((m) => m.uid);
      if (typeof query.uid !== "string") return visible;
      const from = Number(query.uid.split(":")[0]);
      const hits = visible.filter((u) => u >= from);
      return hits.length > 0 ? hits : maxUid > 0 ? [maxUid] : [];
    },
    fetch: async function* (uids: number[], query: { source?: boolean }) {
      for (const m of mails.filter((x) => uids.includes(x.uid))) {
        yield {
          uid: m.uid,
          envelope: { subject: m.subject, date: new Date(m.date), messageId: m.messageId, from: [{ address: "bills@x.cl" }] },
          ...(query.source ? { source: Buffer.from(`Content-Type: text/plain\r\n\r\n${m.body}`), bodyStructure: { type: "text/plain", part: "1" } } : {}),
        };
      }
    },
  };
  const connect = async () => client as unknown as ImapFlow;
  return { searches, lists: () => lists, connect, session: new MailSession({ connect, sleep: async () => undefined }) };
}

const SPEC: MailStreamSpec = { from: "bills@x.cl", label: "test bills", wantSubject: () => true, dir: "cursor-test", stream: "test/bills", bootstrapDays: 45 };
const INBOX = { address: "inbox", first: true };
const TODAY = "2026-03-31";
const NOW = new Date("2026-03-31T15:00:00Z");
const read = (mails: FakeMail[], opts: Parameters<typeof fakeMailbox>[1] = {}, dryRun = false, now = NOW) =>
  readMailStream(fakeMailbox(mails, opts).session, SPEC, { dryRun, now, todayYmd: TODAY });

const mail = (uid: number, day: string): FakeMail => ({ uid, messageId: `<m${uid}@x>`, subject: `Bill ${uid}`, date: `${day}T15:00:00Z`, body: `body ${uid}` });
const A = mail(1, "2026-03-05");
const B = mail(2, "2026-03-10");
const OLD = mail(3, "2025-12-01");

describe("mail streams (cursor + pending)", () => {
  let root: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mail-cursor-"));
    process.env.CFRASER_CSV_DIR = root;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const d of ["mail-cache", "mail-cursor", "mail-pending"]) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  });

  it("a document replay takes the captured mails instead of the mailbox, once, and marks the old ones", async () => {
    await read([A, B, OLD]);
    for (const d of ["mail-cursor", "mail-pending"]) fs.rmSync(path.join(root, d), { recursive: true });
    const session = new MailSession({ connect: async () => Promise.reject(new Error("a replay opens no mailbox")) });
    vi.stubEnv("NW_TRACKER_DOCUMENT_REPLAY", "1");
    try {
      const spec = { ...SPEC, wantSubject: (subject: string) => subject !== "Bill 2" };
      const first = await readMailStream(session, spec, { dryRun: false, now: NOW, todayYmd: TODAY });
      expect(first.fresh).toBe(2);
      expect(first.pending.map((p) => [p.id, p.old])).toEqual([["<m3@x>", true], ["<m1@x>", undefined]]);
      const second = await readMailStream(session, spec, { dryRun: false, now: NOW, todayYmd: TODAY });
      expect([second.fresh, second.pending.length]).toEqual([0, 2]);
      expect(readMailCursor(SPEC.stream, INBOX)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads every inbox from its own cursor and stages a mail that is in two of them once", async () => {
    const readBoth = (gmail: FakeMail[], proton: FakeMail[]) =>
      readMailStream(
        new MailSession({ inboxes: [{ address: "me@gmail.com", connect: fakeMailbox(gmail).connect }, { address: "me@proton.me", connect: fakeMailbox(proton).connect }] }),
        SPEC,
        { dryRun: false, now: NOW, todayYmd: TODAY }
      );
    const first = await readBoth([A], [{ ...A, uid: 9 }, { ...B, uid: 8 }]);
    expect(first.fresh).toBe(2);
    expect(first.pending.map((p) => p.id)).toEqual(["<m1@x>", "<m2@x>"]);
    expect(readMailCursor(SPEC.stream, { address: "me@gmail.com", first: true })?.last_uid).toBe(1);
    expect(readMailCursor(SPEC.stream, { address: "me@proton.me", first: false })?.last_uid).toBe(9);
    const later = await readBoth([A], [{ ...A, uid: 9 }, { ...B, uid: 8 }, mail(10, "2026-03-30")]);
    expect(later.bootstrapped).toBe(false);
    expect(later.fresh).toBe(1);
  });

  it("never reads one inbox from another's cursor when the first inbox of the config changes", async () => {
    await read([A]);
    expect(readMailCursor(SPEC.stream, { address: "other@x.cl", first: true })).toBeNull();
  });

  const cursorDir = () => path.join(root, "mail-cursor");
  /** A cursor as written when there was one inbox: the stream's name alone, no `inbox`. */
  const asOneInboxCursor = () => {
    const file = path.join(cursorDir(), "test-bills@inbox.json");
    const { inbox: _dropped, ...unnamed } = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.rmSync(file);
    fs.writeFileSync(path.join(cursorDir(), "test-bills.json"), JSON.stringify(unnamed));
  };

  it("adopts a one-inbox cursor for the first inbox and renames it by the inbox; a dry run leaves it", async () => {
    await read([A]);
    asOneInboxCursor();
    expect(readMailCursor(SPEC.stream, { address: "b@x.cl", first: false })).toBeNull();
    await read([A], {}, true);
    expect(fs.readdirSync(cursorDir())).toEqual(["test-bills.json"]);
    const r = await read([A, B]);
    expect(r).toMatchObject({ bootstrapped: false, fresh: 1 });
    expect(fs.readdirSync(cursorDir())).toEqual(["test-bills@inbox.json"]);
  });

  it("keeps each inbox's cursor when the config is reordered", async () => {
    const readIn = (addresses: string[]) =>
      readMailStream(new MailSession({ inboxes: addresses.map((address) => ({ address, connect: fakeMailbox([A]).connect })) }), SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    await readIn(["a@x.cl", "b@x.cl"]);
    expect((await readIn(["b@x.cl", "a@x.cl"])).bootstrapped).toBe(false);
    expect(fs.readdirSync(cursorDir()).sort()).toEqual(["test-bills@a-x-cl.json", "test-bills@b-x-cl.json"]);
  });

  it("refuses to take another address's cursor whose name slugs alike", async () => {
    await read([A]);
    expect(() => readMailCursor(SPEC.stream, { address: "in.box@", first: true })).not.toThrow();
    expect(() => readMailCursor(SPEC.stream, { address: "Inbox", first: true })).toThrow(/is the cursor of inbox/);
  });

  it("reads the full history on the first read of an inbox, stages it and starts the cursor at the mailbox's end", async () => {
    const r = await read([OLD, A, B]);
    expect(r).toMatchObject({ bootstrapped: true, fresh: 3, stale: [] });
    expect(r.pending.map((p) => p.id)).toEqual(["<m3@x>", "<m1@x>", "<m2@x>"]);
    expect(readMailCursor(SPEC.stream, INBOX)).toEqual({ inbox: "inbox", uid_validity: "7", last_uid: 3, recheck_from: 3, seen: [], searched_at: NOW.toISOString() });
  });

  it("then searches only the UIDs after the cursor, with the stream's query, from a few days before the previous search", async () => {
    await read([A, B]);
    const box = fakeMailbox([A, B, mail(5, "2026-03-30")]);
    const r = await readMailStream(box.session, SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    // SINCE = previous search (NOW) − 2 days, as its first DST-safe candidate (one day earlier).
    expect(box.searches).toEqual([{ from: "bills@x.cl", uid: "3:*", since: new Date("2026-03-28T15:00:00Z") }]);
    expect(r).toMatchObject({ bootstrapped: false, fresh: 1 });
    // Nothing was released: the first two are still pending.
    expect(r.pending.map((p) => p.id)).toEqual(["<m1@x>", "<m2@x>", "<m5@x>"]);
    expect(readMailCursor(SPEC.stream, INBOX)).toEqual({ inbox: "inbox", uid_validity: "7", last_uid: 5, recheck_from: 2, seen: [5], searched_at: NOW.toISOString() });
  });

  it("asks the next DST-safe day when the first SINCE answers nothing, before it counts as nothing new", async () => {
    await read([A, B]);
    const box = fakeMailbox([A, B]);
    await readMailStream(box.session, SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    expect(box.searches.map((q) => q.since)).toEqual([new Date("2026-03-28T15:00:00Z"), new Date("2026-03-27T15:00:00Z")]);
  });

  it("lists the mailboxes once per connection, however many streams it reads", async () => {
    const box = fakeMailbox([A, B]);
    await readMailStream(box.session, SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    await readMailStream(box.session, { ...SPEC, stream: "test/other" }, { dryRun: false, now: NOW, todayYmd: TODAY });
    await readMailStream(box.session, SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    expect(box.lists()).toBe(1);
  });

  it("searches without a date once for a cursor written before searched_at existed, then records it", async () => {
    await read([A, B]);
    const file = path.join(root, "mail-cursor", fs.readdirSync(path.join(root, "mail-cursor"))[0]!);
    const { searched_at: _dropped, ...legacy } = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify(legacy));
    const box = fakeMailbox([A, B, mail(5, "2026-03-30")]);
    await readMailStream(box.session, SPEC, { dryRun: false, now: NOW, todayYmd: TODAY });
    expect(box.searches).toEqual([{ from: "bills@x.cl", uid: "3:*" }]);
    expect(readMailCursor(SPEC.stream, INBOX)?.searched_at).toBe(NOW.toISOString());
  });

  it("stages a late mail with an old date: the UID decides, not the date", async () => {
    await read([A, B]);
    const r = await read([A, B, { ...mail(9, "2025-01-01"), subject: "Old bill" }]);
    expect(r.fresh).toBe(1);
    expect(r.pending.map((p) => p.id)).toContain("<m9@x>");
  });

  it("advances the cursor to the mailbox's end when nothing matched, and ignores the last message IMAP returns past the end", async () => {
    await read([A, B]);
    const r = await read([A, B]);
    expect(r.fresh).toBe(0);
    expect(readMailCursor(SPEC.stream, INBOX)).toMatchObject({ last_uid: 2, recheck_from: 2, seen: [] });
  });

  it("finds a mail the previous run's search had not indexed yet, and never stages a seen UID twice", async () => {
    await read([A]);
    const C = mail(2, "2026-03-20");
    const D = mail(3, "2026-03-21");
    // UID 2 arrived but is not searchable yet; UID 3 is.
    const first = await read([A, C, D], { hidden: [2] });
    expect(first.fresh).toBe(1);
    expect(readMailCursor(SPEC.stream, INBOX)).toMatchObject({ last_uid: 3, recheck_from: 1, seen: [3] });
    // Both released (a final answer), then the next run's search returns both.
    fs.rmSync(path.join(root, "mail-pending"), { recursive: true, force: true });
    const second = await read([A, C, D]);
    expect(second.fresh).toBe(1);
    expect(second.pending.map((p) => p.id)).toEqual(["<m2@x>"]);
  });

  it("bounds the first read by the history its source allows", async () => {
    const r = await readMailStream(fakeMailbox([OLD, A, B]).session, { ...SPEC, fullHistoryDays: 45 }, { dryRun: false, now: NOW, todayYmd: TODAY });
    expect(r).toMatchObject({ bootstrapped: true, fresh: 2 });
    expect(r.pending.map((p) => p.id)).toEqual(["<m1@x>", "<m2@x>"]);
  });

  it("reads the normal window again when UIDVALIDITY changes, never the full history", async () => {
    await read([A, B]);
    const r = await read([{ ...OLD, uid: 100 }, { ...A, uid: 101 }, { ...B, uid: 102 }], { uidValidity: 8n });
    expect(r.bootstrapped).toBe(true);
    expect(r.fresh).toBe(2);
    expect(readMailCursor(SPEC.stream, INBOX)).toMatchObject({ uid_validity: "8", last_uid: 102 });
    // The same mails (same message ids) are still one pending entry each.
    expect(listPendingMails(SPEC.stream)).toHaveLength(2);
  });

  it("throws on a failed search and leaves cursor and pending as they were", async () => {
    await read([A]);
    const before = readMailCursor(SPEC.stream, INBOX);
    await expect(read([A, B], { failSearch: true })).rejects.toThrow(/failed/);
    expect(readMailCursor(SPEC.stream, INBOX)).toEqual(before);
    expect(listPendingMails(SPEC.stream).map((p) => p.id)).toEqual(["<m1@x>"]);
  });

  it("writes nothing on a dry run, and returns what pending would hold", async () => {
    const r = await read([A, B], {}, true);
    expect(r.pending.map((p) => p.id)).toEqual(["<m1@x>", "<m2@x>"]);
    expect(readMailCursor(SPEC.stream, INBOX)).toBeNull();
    expect(fs.existsSync(path.join(root, "mail-pending"))).toBe(false);
  });

  it("lists a mail pending for more than 45 days as stale, keeping its first staging time", async () => {
    await read([A]);
    const later = new Date(NOW.getTime() + (PENDING_LIMIT_DAYS + 1) * 86_400_000);
    const r = await read([A, B], {}, false, later);
    expect(r.stale.map((p) => p.id)).toEqual(["<m1@x>"]);
    expect(r.pending.find((p) => p.id === "<m1@x>")!.staged_at).toBe(NOW.toISOString());
  });

  it("refuses a mailbox without UIDNEXT instead of starting a cursor at 0 (the next run would stage the sender's whole history)", async () => {
    await expect(read([A, B], { noUidNext: true })).rejects.toThrow(/UIDNEXT/);
    expect(readMailCursor(SPEC.stream, INBOX)).toBeNull();
  });

  it("refuses two streams of one command that would share a cursor and a pending folder", () => {
    expect(() => assertDistinctStreams(["utility-bills/enel", "utility-bills/metrogas"])).not.toThrow();
    expect(() => assertDistinctStreams(["utility-bills/hoa_a", "utility-bills/hoa_a"])).toThrow(/share one cursor/);
    expect(() => assertDistinctStreams(["payment-receipts/a_b", "payment-receipts/a-b"])).toThrow(/share one cursor/);
  });

  it("releases a pending mail by hand only with a reason, logging the mail and the reason", async () => {
    await read([A, B]);
    expect(() => releasePendingMailByHand(SPEC.stream, "<m1@x>", "  ")).toThrow(/reason/);
    expect(() => releasePendingMailByHand(SPEC.stream, "<nope@x>", "gone")).toThrow(/no pending mail/);
    expect(listPendingMails(SPEC.stream).map((p) => p.id)).toEqual(["<m1@x>", "<m2@x>"]);
    releasePendingMailByHand(SPEC.stream, "<m1@x>", "decoder cannot read the 2026 layout; booked by hand", NOW);
    expect(listPendingMails(SPEC.stream).map((p) => p.id)).toEqual(["<m2@x>"]);
    const logged = fs.readFileSync(releasedByHandLogFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(logged).toEqual([
      expect.objectContaining({ released_at: NOW.toISOString(), stream: "test-bills", reason: "decoder cannot read the 2026 layout; booked by hand", id: "<m1@x>" }),
    ]);
    // The log lives beside the pending folders, so listing a stream never reads it.
    expect(listPendingStreams()).toEqual(["test-bills"]);
    fs.rmSync(releasedByHandLogFile());
  });

  it("newUidsSinceCursor: past the cursor, or in the recheck range and unseen", () => {
    expect(newUidsSinceCursor([4, 5, 6, 9], { uid_validity: "1", last_uid: 6, recheck_from: 3, seen: [5, 6] })).toEqual([4, 9]);
  });
});

describe("sending pending mails (finality)", () => {
  let root: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mail-pending-"));
    process.env.CFRASER_CSV_DIR = root;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const d of ["mail-cache", "mail-cursor", "mail-pending"]) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  });

  const answer = (status: IngestResult["status"], retry = false, message?: string): IngestResult =>
    ({ status, kind: "x", schema_version: 1, retry, dry_run: false, ...(message ? { message } : {}), details: {} }) as IngestResult;

  /** Stage mails 1..n as pending and return them as stream mails. */
  async function staged(mails: FakeMail[]): Promise<StreamMail<null>[]> {
    const r = await read(mails);
    return r.pending.map((pending) => ({ source: null, stream: SPEC.stream, label: SPEC.label, pending }));
  }
  const ids = () => listPendingMails(SPEC.stream).map((p) => p.id);
  const decodeBody = (m: StreamMail<null>) => {
    const text = m.pending.mail.text;
    if (text.includes("broken")) throw new Error("no amount");
    if (text.includes("marketing")) return null;
    return m.pending.mail.message_id;
  };
  const common = { reads: [], decode: decodeBody, assemble: (d: { decoded: string; mail: StreamMail<null> }[]) => groupDecoded(d, (x: string) => x) };

  it("releases every mail of an applied envelope and a mail that decodes to null; keeps an undecodable one as a problem", async () => {
    const mails = await staged([A, B, { ...mail(3, "2026-03-12"), body: "marketing" }, { ...mail(4, "2026-03-13"), body: "broken" }]);
    const sent: string[][] = [];
    const r = await sendPendingMails({ ...common, mails, perItem: false, send: async (items) => (sent.push(items), answer("applied")) });
    expect(sent).toEqual([["<m1@x>", "<m2@x>"]]);
    expect(r.problems).toEqual([expect.stringMatching(/^UNDECODABLE .*no amount/)]);
    expect(ids()).toEqual(["<m4@x>"]);
  });

  it("keeps the envelope's mails on retry and on a send the server never answered", async () => {
    const mails = await staged([A, B]);
    const retry = await sendPendingMails({ ...common, mails, perItem: false, send: async () => answer("applied", true) });
    expect(retry.problems).toEqual([]);
    expect(ids()).toEqual(["<m1@x>", "<m2@x>"]);
    const down = await sendPendingMails({ ...common, mails, perItem: false, send: async () => Promise.reject(new Error("connect ECONNREFUSED")) });
    expect(down.problems).toEqual([expect.stringMatching(/^FAILED/)]);
    expect(ids()).toEqual(["<m1@x>", "<m2@x>"]);
  });

  it("resends each item alone after a conflicting envelope: the conflict is final and a problem, the rest apply", async () => {
    const mails = await staged([A, B]);
    const sent: string[][] = [];
    const r = await sendPendingMails({
      ...common,
      mails,
      perItem: false,
      send: async (items) => (sent.push(items), items.includes("<m2@x>") ? answer("conflict", false, "bill 2 differs") : answer("applied")),
    });
    expect(sent).toEqual([["<m1@x>", "<m2@x>"], ["<m1@x>"], ["<m2@x>"]]);
    expect(r.problems).toEqual(["CONFLICT: bill 2 differs"]);
    expect(ids()).toEqual([]);
  });

  it("per item: a retry stays pending, and is sent again in the same run after another item applied", async () => {
    const mails = await staged([A, B]);
    let orderOnFile = false;
    const sent: string[] = [];
    await sendPendingMails({
      ...common,
      mails: [...mails].reverse(),
      perItem: true,
      send: async ([id]) => {
        sent.push(id!);
        if (id === "<m1@x>") {
          orderOnFile = true;
          return answer("applied");
        }
        return orderOnFile ? answer("applied") : answer("applied", true);
      },
    });
    expect(sent).toEqual(["<m2@x>", "<m1@x>", "<m2@x>"]);
    expect(ids()).toEqual([]);
    // Nothing applied: the retried mails are not sent again, and stay.
    for (const d of ["mail-cursor", "mail-pending"]) fs.rmSync(path.join(root, d), { recursive: true, force: true });
    const still = await staged([A, B]);
    await sendPendingMails({ ...common, mails: still, perItem: true, send: async () => answer("applied", true) });
    expect(ids()).toEqual(["<m1@x>", "<m2@x>"]);
  });

  it("releases nothing on a dry run (no send)", async () => {
    const mails = await staged([A, { ...B, body: "marketing" }]);
    await sendPendingMails({ ...common, mails, perItem: false, send: null });
    expect(ids()).toEqual(["<m1@x>", "<m2@x>"]);
  });

  it("reports a stale pending mail as a problem", async () => {
    await read([A]);
    const later = new Date(NOW.getTime() + (PENDING_LIMIT_DAYS + 1) * 86_400_000);
    const r = await read([A], {}, false, later);
    const mails = r.pending.map((pending) => ({ source: null, stream: SPEC.stream, label: SPEC.label, pending }));
    const out = await sendPendingMails({ ...common, reads: [{ label: SPEC.label, read: r }], mails, perItem: false, send: async () => answer("applied", true) });
    expect(out.problems).toEqual([expect.stringMatching(/pending since 2026-03-31.*mail:pending .*--stream=test\/bills/)]);
  });

  it("does not report a stale mail that got its final answer in the same run", async () => {
    await read([A]);
    const later = new Date(NOW.getTime() + (PENDING_LIMIT_DAYS + 1) * 86_400_000);
    const r = await read([A], {}, false, later);
    const mails = r.pending.map((pending) => ({ source: null, stream: SPEC.stream, label: SPEC.label, pending }));
    const out = await sendPendingMails({ ...common, reads: [{ label: SPEC.label, read: r }], mails, perItem: false, send: async () => answer("applied") });
    expect(out.problems).toEqual([]);
    expect(ids()).toEqual([]);
  });
});
