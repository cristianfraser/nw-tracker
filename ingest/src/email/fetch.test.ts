import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROKER_EMAIL_SENDERS, brokerEmailWatermark, fetchBrokerEmails, resolveBrokerEmailStatePath, searchBrokerEmails, unseenBrokerEmails } from "./fetch.js";
import { MAIL_FULL_HISTORY_DAYS } from "./firstRun.js";
import { MailSession } from "./imapSession.js";

function fakeClient(mails: { uid: number; from: string; subject: string }[], opts: { noMessageId?: boolean } = {}) {
  const searches: Record<string, unknown>[] = [];
  const client = {
    mailbox: { uidValidity: 7n, uidNext: 10 },
    async list() {
      return [{ specialUse: "\\All", path: "All Mail" }];
    },
    getMailboxLock: async () => ({ release: () => undefined }),
    async search(query: Record<string, unknown>) {
      searches.push(query);
      return mails.map((m) => m.uid);
    },
    fetch: async function* (uids: number[]) {
      for (const m of mails.filter((x) => uids.includes(x.uid))) {
        yield {
          uid: m.uid,
          envelope: { ...(opts.noMessageId ? {} : { messageId: `<${m.uid}@x>` }), subject: m.subject, date: new Date("2026-12-14T15:00:00Z"), from: [{ address: m.from }] },
          bodyParts: new Map([["text", Buffer.from("Compraste 1 acción")]]),
        };
      }
    },
  };
  return { client: client as unknown as ImapFlow, searches };
}

describe("broker mail search", () => {
  it("asks every sender in ONE search and attributes each mail by its own From", async () => {
    const box = fakeClient([
      { uid: 4, from: "hola@fintual.com", subject: "Recibimos tu depósito" },
      { uid: 9, from: "racional@racional.cl", subject: "Compraste VOO" },
    ]);
    const emails = await searchBrokerEmails(box.client, new Date("2026-12-15T12:00:00Z"), "me@x.cl");
    expect(box.searches).toEqual([{ or: BROKER_EMAIL_SENDERS.map((from) => ({ from })), since: new Date("2026-12-14T12:00:00Z") }]);
    expect(emails.map((e) => [e.message_id, e.sender, e.subject])).toEqual([
      ["<4@x>", "hola@fintual.com", "Recibimos tu depósito"],
      ["<9@x>", "racional@racional.cl", "Compraste VOO"],
    ]);
  });

  it("costs the two DST-safe searches when nothing is new, not eight", async () => {
    const box = fakeClient([]);
    expect(await searchBrokerEmails(box.client, new Date("2026-12-15T12:00:00Z"), "me@x.cl")).toEqual([]);
    expect(box.searches).toHaveLength(2);
  });
});

describe("unseenBrokerEmails", () => {
  const mail = (id: string, date: string) => ({ message_id: id, sender: "hola@fintual.com", subject: id, snippet: "", date });
  const found = [mail("b", "2026-12-15T15:00:00.000Z"), mail("a", "2026-12-14T15:00:00.000Z")];

  it("keeps every mail of a first run, which has no watermark", () => {
    expect(unseenBrokerEmails(found, null).map((e) => e.message_id)).toEqual(["a", "b"]);
  });

  it("drops the mails up to the watermark", () => {
    expect(unseenBrokerEmails(found, new Date("2026-12-14T15:00:00.000Z")).map((e) => e.message_id)).toEqual(["b"]);
  });
});

describe("fetchBrokerEmails over several inboxes", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-mail-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    fs.rmSync(resolveBrokerEmailStatePath(), { force: true });
    fs.rmSync(path.join(dir, "mail-cursor"), { recursive: true, force: true });
  });

  const FIRST = { address: "a@x.cl", first: true };
  const box = (opts: { noMessageId?: boolean } = {}) => async () =>
    Object.assign(fakeClient([{ uid: 4, from: "hola@fintual.com", subject: "Recibimos tu depósito" }], opts).client, { logout: async () => undefined });
  const down = async (): Promise<ImapFlow> => {
    throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
  };
  const fetchFrom = (first: () => Promise<ImapFlow>, second: () => Promise<ImapFlow>) =>
    fetchBrokerEmails(new MailSession({ inboxes: [{ address: "a@x.cl", connect: first }, { address: "b@x.cl", connect: second }], delaysMs: [] }));

  it("keeps a one-inbox file's date until the first inbox has its own", async () => {
    fs.writeFileSync(resolveBrokerEmailStatePath(), JSON.stringify({ last_seen_at: "2026-01-02T00:00:00.000Z", updated_at: "x" }));
    await fetchFrom(down, box());
    expect(brokerEmailWatermark(FIRST)).toBe("2026-01-02T00:00:00.000Z");
    await fetchFrom(box(), box());
    expect(brokerEmailWatermark(FIRST)).toBe("2026-12-14T15:00:00.000Z");
    expect(fs.readFileSync(resolveBrokerEmailStatePath(), "utf8")).not.toContain("last_seen_at");
  });

  it("reads an inbox's full history once, then a week while it holds no broker mail, and a window named by hand always", async () => {
    const empty = fakeClient([]);
    const session = () => new MailSession({ inboxes: [{ address: "a@x.cl", connect: async () => Object.assign(empty.client, { logout: async () => undefined }) }], delaysMs: [] });
    const daysBack = () => Math.round((Date.now() - (empty.searches.at(-1)!.since as Date).getTime()) / 86_400_000);
    await fetchBrokerEmails(session());
    // The search starts a day or two before the day asked for (the DST-safe candidates).
    expect(daysBack()).toBeGreaterThanOrEqual(MAIL_FULL_HISTORY_DAYS);
    await fetchBrokerEmails(session());
    expect(daysBack()).toBeLessThan(10);
    await fetchBrokerEmails(session(), { sinceDays: 90 });
    expect(daysBack()).toBeGreaterThanOrEqual(90);
    expect(daysBack()).toBeLessThan(93);
  });

  it("does not complete an inbox on a read that marks nothing (--no-mark)", async () => {
    const empty = fakeClient([]);
    const session = () => new MailSession({ inboxes: [{ address: "a@x.cl", connect: async () => Object.assign(empty.client, { logout: async () => undefined }) }], delaysMs: [] });
    await fetchBrokerEmails(session(), { markSeen: false });
    await fetchBrokerEmails(session());
    expect(Math.round((Date.now() - (empty.searches.at(-1)!.since as Date).getTime()) / 86_400_000)).toBeGreaterThanOrEqual(MAIL_FULL_HISTORY_DAYS);
  });

  it("keeps two inboxes' mails without a Message-ID apart", async () => {
    const r = await fetchFrom(box({ noMessageId: true }), box({ noMessageId: true }));
    expect(r.emails.map((e) => e.message_id).sort()).toEqual(["uid-4-a@x.cl", "uid-4-b@x.cl"]);
  });
});
