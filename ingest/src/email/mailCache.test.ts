import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MailSession } from "./imapSession.js";
import { MAIL_CACHE_KEEP_DAYS, MailCache } from "./mailCache.js";
import { archiveMails } from "./mailFetcher.js";

type FakeMail = { uid: number; messageId?: string; subject: string; date: string; body: string };

/** A fake All Mail holding `mails`; counts the fetches that carry a source. */
function fakeMailbox(mails: FakeMail[], uidValidity = 7n) {
  const stats = { sourceFetches: 0, uidsWithSource: [] as number[] };
  const envelope = (m: FakeMail) => ({
    subject: m.subject,
    date: new Date(m.date),
    ...(m.messageId ? { messageId: m.messageId } : {}),
    from: [{ address: "bills@x.cl", name: "Bills" }],
  });
  const client = {
    usable: true,
    mailbox: { uidValidity },
    logout: async () => undefined,
    list: async () => [{ specialUse: "\\All", path: "All Mail" }],
    getMailboxLock: async () => ({ release: () => undefined }),
    search: async () => mails.map((m) => m.uid),
    fetch: async function* (uids: number[], query: { source?: boolean }) {
      for (const m of mails.filter((x) => uids.includes(x.uid))) {
        if (query.source) {
          stats.sourceFetches++;
          stats.uidsWithSource.push(m.uid);
        }
        yield {
          uid: m.uid,
          envelope: envelope(m),
          ...(query.source ? { source: Buffer.from(`Content-Type: text/plain\r\n\r\n${m.body}`), bodyStructure: { type: "text/plain", part: "1" } } : {}),
        };
      }
    },
  };
  return { stats, session: new MailSession({ connect: async () => client as unknown as ImapFlow, sleep: async () => undefined }) };
}

describe("archiveMails mail cache", () => {
  let root: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mail-cache-"));
    process.env.CFRASER_CSV_DIR = root;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    fs.rmSync(path.join(root, "mail-cache"), { recursive: true, force: true });
  });

  const base = { from: "bills@x.cl", label: "test bills", fromYmd: "2026-03-01", toYmd: "2026-03-31", wantSubject: () => true, dir: "cache-test", fileName: "out.json" };
  const mails: FakeMail[] = [
    { uid: 1, messageId: "<a@x>", subject: "Bill A", date: "2026-03-05T15:00:00Z", body: "alpha" },
    { uid: 2, messageId: "<b@x>", subject: "Bill B", date: "2026-03-10T15:00:00Z", body: "beta" },
  ];
  const staged = () => fs.readFileSync(path.join(root, "cache-test", "out.json"), "utf8");

  it("downloads a body once: the second run of a window stages the same file with no source fetch", async () => {
    const first = fakeMailbox(mails);
    const r1 = await archiveMails({ ...base, session: first.session });
    const file1 = staged();
    const second = fakeMailbox(mails);
    const r2 = await archiveMails({ ...base, session: second.session });
    expect(r1).toMatchObject({ count: 2, fresh: 2 });
    expect(r2).toMatchObject({ count: 2, fresh: 0 });
    expect(second.stats.sourceFetches).toBe(0);
    expect(staged()).toBe(file1);
  });

  it("downloads only a mail new in the window", async () => {
    await archiveMails({ ...base, session: fakeMailbox(mails).session });
    const more = [...mails, { uid: 3, messageId: "<c@x>", subject: "Bill C", date: "2026-03-20T15:00:00Z", body: "gamma" }];
    const box = fakeMailbox(more);
    const r = await archiveMails({ ...base, session: box.session });
    expect(r).toMatchObject({ count: 3, fresh: 1 });
    expect(box.stats.uidsWithSource).toEqual([3]);
    expect(JSON.parse(staged()).map((m: { message_id: string }) => m.message_id)).toEqual(["<a@x>", "<b@x>", "<c@x>"]);
  });

  it("keys a mail without a Message-ID on UIDVALIDITY and UID, and sends it under an id that survives a new UIDVALIDITY", async () => {
    const noId: FakeMail[] = [{ uid: 9, subject: "No id", date: "2026-03-05T15:00:00Z", body: "x" }];
    await archiveMails({ ...base, session: fakeMailbox(noId, 7n).session });
    const id = JSON.parse(staged())[0].message_id;
    expect(id).toMatch(/^nomid-[0-9a-f]{32}$/);
    expect(await archiveMails({ ...base, session: fakeMailbox(noId, 7n).session })).toMatchObject({ fresh: 0 });
    // A new UIDVALIDITY is a new mailbox generation: the mail downloads again, under the same id.
    expect(await archiveMails({ ...base, session: fakeMailbox([{ ...noId[0]!, uid: 41 }], 8n).session })).toMatchObject({ fresh: 1 });
    expect(JSON.parse(staged())[0].message_id).toBe(id);
  });

  it("gives two distinct mails without a Message-ID (same sender, second and subject) two ids", async () => {
    const twins: FakeMail[] = [
      { uid: 11, subject: "Comprobante", date: "2026-03-05T15:00:00Z", body: "pago 1" },
      { uid: 12, subject: "Comprobante", date: "2026-03-05T15:00:00Z", body: "pago 2" },
    ];
    await archiveMails({ ...base, session: fakeMailbox(twins).session });
    const ids = JSON.parse(staged()).map((m: { message_id: string }) => m.message_id);
    expect(new Set(ids).size).toBe(2);
  });

  it("applies keep and the window to cached mails", async () => {
    await archiveMails({ ...base, session: fakeMailbox(mails).session });
    const box = fakeMailbox(mails);
    const r = await archiveMails({ ...base, keep: (m) => m.text === "beta", session: box.session });
    expect(box.stats.sourceFetches).toBe(0);
    expect(r).toMatchObject({ count: 1, fresh: 0 });
    const narrow = await archiveMails({ ...base, toYmd: "2026-03-07", session: fakeMailbox(mails).session });
    expect(narrow).toMatchObject({ count: 1, fresh: 0 });
  });

  it("deletes the entry no search returned for the keep period, and only that one", async () => {
    await archiveMails({ ...base, session: fakeMailbox(mails).session });
    const cache = new MailCache(base.dir, base.label);
    expect(fs.readdirSync(cache.dir)).toHaveLength(2);
    // Every entry is old, but a later search returns mail 2 only: it is touched, mail 1's is not.
    const old = new Date(Date.now() - (MAIL_CACHE_KEEP_DAYS + 1) * 86_400_000);
    for (const n of fs.readdirSync(cache.dir)) fs.utimesSync(path.join(cache.dir, n), old, old);
    const box = fakeMailbox([mails[1]!]);
    const r = await archiveMails({ ...base, session: box.session });
    expect(r).toMatchObject({ count: 1, fresh: 0 });
    expect(fs.readdirSync(cache.dir)).toHaveLength(1);
    expect(cache.read<{ text: string; attachments?: never }>("mid:<b@x>", false)?.text).toBe("beta");
    expect(cache.read("mid:<a@x>", false)).toBeNull();
  });

  it("counts as fresh only downloaded mails that are staged", async () => {
    const r = await archiveMails({ ...base, keep: (m) => m.text === "beta", session: fakeMailbox(mails).session });
    expect(r).toMatchObject({ count: 1, fresh: 1 });
  });

  it("reads an entry of another cache format as missing", async () => {
    await archiveMails({ ...base, session: fakeMailbox(mails).session });
    const cache = new MailCache(base.dir, base.label);
    for (const n of fs.readdirSync(cache.dir)) {
      const file = path.join(cache.dir, n);
      const entry = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...entry, format: 0 }));
    }
    const box = fakeMailbox(mails);
    expect(await archiveMails({ ...base, session: box.session })).toMatchObject({ fresh: 2 });
    expect(box.stats.uidsWithSource).toEqual([1, 2]);
  });

  it("keeps the caches of different sources apart", () => {
    expect(new MailCache("d", "a bills").dir).not.toBe(new MailCache("d", "b bills").dir);
    expect(new MailCache("d1", "x").dir).not.toBe(new MailCache("d2", "x").dir);
  });
});
