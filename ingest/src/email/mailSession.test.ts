import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setForceRefetch } from "../documentLedger.js";
import { MailboxUnreadableError } from "./imapErrors.js";
import { MailSession, withMailSession } from "./imapSession.js";
import { skippedMailLines } from "./historyRead.js";
import { MAIL_FULL_HISTORY_DAYS } from "./firstRun.js";
import { archiveMails, DEFAULT_MAIL_WINDOW_DAYS, fetchMailDocuments, searchMailSince, withAllMail, type MailSource } from "./mailFetcher.js";

function failure(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(code), { code, ...extra });
}

type FakeClient = { id: number; loggedOut: boolean } & Record<string, unknown>;

/** A connector that counts connects; every client answers an empty All Mail. */
function fakeConnector() {
  const clients: FakeClient[] = [];
  const connect = async () => {
    const client: FakeClient = {
      mailbox: { uidValidity: 7n, uidNext: 10 },
      id: clients.length + 1,
      loggedOut: false,
      logout: async () => {
        client.loggedOut = true;
      },
      list: async () => [{ specialUse: "\\All", path: "All Mail" }],
      getMailboxLock: async () => ({ release: () => undefined }),
      search: async () => [],
      fetch: async function* () {
        // nothing matches
      },
    };
    clients.push(client);
    return client as unknown as ImapFlow;
  };
  return { clients, connect };
}

const noSleep = async () => undefined;

describe("MailSession", () => {
  it("connects once for every unit and logs out once at the end", async () => {
    const { clients, connect } = fakeConnector();
    await withMailSession(
      async (session) => {
        for (let i = 0; i < 5; i++) await session.run(`unit ${i}`, async (c) => (c as unknown as FakeClient).id);
      },
      { connect, sleep: noSleep }
    );
    expect(clients).toHaveLength(1);
    expect(clients[0]!.loggedOut).toBe(true);
  });

  it("does not connect when no unit runs", async () => {
    const { clients, connect } = fakeConnector();
    await withMailSession(async () => undefined, { connect, sleep: noSleep });
    expect(clients).toHaveLength(0);
  });

  it("replaces a connection Gmail closed between units without the retry pause", async () => {
    const { clients, connect } = fakeConnector();
    const sleeps: number[] = [];
    await withMailSession(
      async (session) => {
        await session.run("first", async (c) => {
          // Gmail closed the socket after this unit, while the command was busy elsewhere.
          (c as unknown as FakeClient).usable = false;
        });
        await session.run("second", async () => undefined);
      },
      { connect, sleep: async (ms) => void sleeps.push(ms) }
    );
    expect(clients).toHaveLength(2);
    expect(clients[0]!.loggedOut).toBe(true);
    expect(sleeps).toEqual([]);
  });

  it("reconnects after a dropped connection and reruns only the failed unit", async () => {
    const { clients, connect } = fakeConnector();
    const ran: string[] = [];
    const sleeps: number[] = [];
    let dropped = false;
    await withMailSession(
      async (session) => {
        for (const name of ["a", "b", "c"]) {
          await session.run(name, async (client) => {
            ran.push(`${name}@${(client as unknown as FakeClient).id}`);
            if (name === "b" && !dropped) {
              dropped = true;
              throw failure("ECONNRESET");
            }
          });
        }
      },
      { connect, sleep: async (ms) => void sleeps.push(ms) }
    );
    expect(ran).toEqual(["a@1", "b@1", "b@2", "c@2"]);
    expect(sleeps).toEqual([15_000]);
    expect(clients[0]!.loggedOut).toBe(true);
    expect(clients[1]!.loggedOut).toBe(true);
  });

  it("gives up after two retries of one unit, and closes", async () => {
    const { clients, connect } = fakeConnector();
    const sleeps: number[] = [];
    let attempts = 0;
    await expect(
      withMailSession(
        (session) =>
          session.run("always drops", async () => {
            attempts++;
            throw failure("ETIMEDOUT");
          }),
        { connect, sleep: async (ms) => void sleeps.push(ms) }
      )
    ).rejects.toThrow("ETIMEDOUT");
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([15_000, 60_000]);
    expect(clients.every((c) => c.loggedOut)).toBe(true);
  });

  it("retries a failed connect like a dropped connection", async () => {
    const { clients, connect } = fakeConnector();
    let calls = 0;
    const value = await withMailSession(
      (session) => session.run("unit", async () => "ok"),
      {
        connect: async () => {
          if (calls++ === 0) throw failure("ECONNREFUSED");
          return connect();
        },
        sleep: noSleep,
      }
    );
    expect(value).toBe("ok");
    expect(clients).toHaveLength(1);
  });

  it("throws a refused login at once, keeps the connection for a unit's own error, and still closes", async () => {
    const { clients, connect } = fakeConnector();
    let attempts = 0;
    await expect(
      withMailSession(
        async (session) => {
          await session.run("auth", async () => {
            attempts++;
            throw failure("NoConnection", { authenticationFailed: true, serverResponseCode: "AUTHENTICATIONFAILED" });
          });
        },
        { connect, sleep: noSleep }
      )
    ).rejects.toThrow("NoConnection");
    expect(attempts).toBe(1);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.loggedOut).toBe(true);
  });

  it("closes when the command throws", async () => {
    const { clients, connect } = fakeConnector();
    await expect(
      withMailSession(
        async (session) => {
          await session.run("unit", async () => undefined);
          throw new Error("decode failed");
        },
        { connect, sleep: noSleep }
      )
    ).rejects.toThrow("decode failed");
    expect(clients[0]!.loggedOut).toBe(true);
  });
});

describe("several inboxes", () => {
  const down = async () => {
    throw failure("ECONNREFUSED");
  };

  it("reads the others when one is down, tries it once, and fails the command at the end", async () => {
    const up = fakeConnector();
    const read: string[] = [];
    const sleeps: number[] = [];
    await expect(
      withMailSession(
        async (session) => {
          for (const unit of ["a", "b"]) await session.runAll(unit, async (_client, inbox) => void read.push(`${unit}:${inbox.address}`));
        },
        { inboxes: [{ address: "proton", connect: down }, { address: "gmail", connect: up.connect }], sleep: async (ms) => void sleeps.push(ms) }
      )
    ).rejects.toThrow(/proton \(ECONNREFUSED\)/);
    expect(read).toEqual(["a:gmail", "b:gmail"]);
    expect(sleeps).toEqual([15_000, 60_000]);
    expect(up.clients[0]!.loggedOut).toBe(true);
  });

  it("throws at once when no inbox can be read, and for an error that is not the inbox's", async () => {
    const session = new MailSession({ inboxes: [{ address: "a", connect: down }, { address: "b", connect: down }], sleep: noSleep });
    await expect(session.runAll("x", async () => 1)).rejects.toThrow("ECONNREFUSED");
    const two = fakeConnector();
    const ok = new MailSession({ inboxes: [{ address: "a", connect: two.connect }, { address: "b", connect: two.connect }], sleep: noSleep });
    await expect(
      ok.runAll("x", async () => {
        throw new Error("a mail of a shape nobody takes");
      })
    ).rejects.toThrow("a mail of a shape");
  });
});

describe("an inbox whose mailbox cannot be read", () => {
  const broken = {
    "no All Mail folder": { list: async () => [] },
    "a failed folder list": { list: () => Promise.reject(new Error("Command failed")) },
    "a failed lock": { getMailboxLock: () => Promise.reject(new Error("Command failed")) },
    "a refused search": { search: async () => false },
  };
  const search = (client: ImapFlow) => withAllMail(client, () => searchMailSince(client, { from: "a@x.cl" }, new Date("2026-01-10T00:00:00Z")));

  for (const [what, override] of Object.entries(broken)) {
    it(`${what}: the others are read and the command fails at the end; alone, it is thrown`, async () => {
      const bad = fakeConnector();
      const badConnect = async () => Object.assign(await bad.connect(), override);
      const up = fakeConnector();
      const read: string[] = [];
      const unit = async (client: ImapFlow, inbox: { address: string }) => {
        await search(client);
        read.push(inbox.address);
      };
      await expect(
        withMailSession((session) => session.runAll("x", unit), { inboxes: [{ address: "bad", connect: badConnect }, { address: "up", connect: up.connect }], sleep: noSleep })
      ).rejects.toThrow(/mail not read from bad \(/);
      expect(read).toEqual(["up"]);
      await expect(withMailSession((session) => session.runAll("x", unit), { connect: badConnect, sleep: noSleep })).rejects.toThrow(MailboxUnreadableError);
    });
  }

  it("keeps a lost connection a connection error, which is retried", async () => {
    const box = fakeConnector();
    let locks = 0;
    const connect = async () =>
      Object.assign(await box.connect(), {
        getMailboxLock: async () => {
          if (locks++ === 0) throw failure("NoConnection");
          return { release: () => undefined };
        },
      });
    await withMailSession((session) => session.run("x", search), { connect, sleep: noSleep });
    expect(box.clients).toHaveLength(2);
  });
});

describe("fetchMailDocuments on an inbox that fails midway", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-documents-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Two mails without a Message-ID, both UID 1 and 2. */
  const box = () => {
    const fake = fakeConnector();
    return async () =>
      Object.assign(await fake.connect(), {
        search: async () => [1, 2],
        fetch: async function* () {
          for (const uid of [1, 2]) yield { uid, envelope: { subject: `doc ${uid}`, date: new Date(Date.now() - (3 - uid) * 3_600_000) } };
        },
      });
  };

  it("reports what it had written, and tells two inboxes' mails without a Message-ID apart", async () => {
    const written: string[] = [];
    let failing = true;
    const source: MailSource = {
      label: "test docs",
      ledger: "santander",
      query: { from: "a@x.cl" },
      kindOf: () => "statement",
      documents: (mail) => [
        {
          key: mail.mailKey,
          file: mail.messageId,
          write: async () => {
            if (failing && mail.messageId === "uid-2-bad@x.cl") throw failure("ECONNRESET");
            written.push(mail.messageId);
            return { written: true };
          },
        },
      ],
    };
    const session = new MailSession({ inboxes: [{ address: "bad@x.cl", connect: box() }, { address: "up@x.cl", connect: box() }], delaysMs: [] });
    const result = await fetchMailDocuments(session, source, { step: "test-docs" });
    failing = false;
    await session.close();
    expect(written).toEqual(["uid-1-bad@x.cl", "uid-1-up@x.cl", "uid-2-up@x.cl"]);
    expect(result.saved.map((s) => s.file)).toEqual(written);
    expect(session.unreadInboxes()?.message).toMatch(/bad@x\.cl/);
  });

  it("reads an inbox's full history once, whatever one mail of it does, then the normal window", async () => {
    fs.rmSync(path.join(dir, "mail-cursor"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, ".scraper-documents.json"), { force: true });
    const sinces: Date[] = [];
    let refuse = true;
    const source: MailSource = {
      label: "test docs",
      ledger: "santander",
      query: { from: "a@x.cl" },
      kindOf: () => "statement",
      documents: (mail) => [refuse && mail.uid === 2 ? { key: mail.mailKey, error: "a shape the source does not take" } : { key: mail.mailKey, file: mail.messageId, write: async () => ({ written: true }) }],
    };
    const connect = async () =>
      Object.assign(await box()(), {
        search: async (query: { since: Date }) => {
          sinces.push(query.since);
          return [1, 2];
        },
      });
    const fetchOnce = async (opts: { windowDays?: number; dryRun?: boolean } = {}) => {
      const session = new MailSession({ inboxes: [{ address: "a@x.cl", connect }], sleep: noSleep });
      const result = await fetchMailDocuments(session, source, { step: "first-run-docs", ...opts });
      await session.close();
      return result;
    };
    const daysBack = () => Math.round((Date.now() - sinces.at(-1)!.getTime()) / 86_400_000);

    await fetchOnce({ dryRun: true });
    expect(daysBack()).toBeGreaterThanOrEqual(MAIL_FULL_HISTORY_DAYS);
    await fetchOnce({ windowDays: 5 });
    expect(daysBack()).toBeLessThan(8);
    // A window named by hand completes nothing; the mail that fails is set aside and blocks nothing.
    const first = await fetchOnce();
    expect(daysBack()).toBeGreaterThanOrEqual(MAIL_FULL_HISTORY_DAYS);
    expect(first.errors).toEqual([]);
    expect(skippedMailLines("first-run-docs", ["a@x.cl"])).toEqual([expect.stringMatching(/doc 2.*a shape the source does not take/)]);
    refuse = false;
    await fetchOnce();
    expect(daysBack()).toBeGreaterThanOrEqual(DEFAULT_MAIL_WINDOW_DAYS);
    expect(daysBack()).toBeLessThan(DEFAULT_MAIL_WINDOW_DAYS + 3);
  });

  it("counts a document once when --force writes past the ledger and the unit is run again", async () => {
    let attempts = 0;
    const source: MailSource = {
      label: "test docs",
      ledger: "santander",
      query: { from: "a@x.cl" },
      kindOf: () => "statement",
      documents: (mail) => [
        {
          key: mail.mailKey,
          file: mail.messageId,
          write: async () => {
            if (mail.uid === 2 && attempts++ === 0) throw failure("ECONNRESET");
            return { written: true };
          },
        },
      ],
    };
    setForceRefetch(true);
    try {
      const session = new MailSession({ inboxes: [{ address: "a@x.cl", connect: box() }], sleep: noSleep });
      const result = await fetchMailDocuments(session, source, { step: "test-docs" });
      await session.close();
      expect(result.saved.map((s) => s.file)).toEqual(["uid-1-a@x.cl", "uid-2-a@x.cl"]);
    } finally {
      setForceRefetch(false);
    }
  });
});

describe("archiveMails on a shared session", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-session-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("several archives of one command open one connection", async () => {
    const { clients, connect } = fakeConnector();
    const session = new MailSession({ connect, sleep: noSleep });
    try {
      for (const sender of ["a@x.cl", "b@x.cl", "c@x.cl"]) {
        const { count } = await archiveMails({
          session,
          from: sender,
          label: sender,
          fromYmd: "2026-01-01",
          toYmd: "2026-01-10",
          wantSubject: () => true,
          dir: "mail-session-test",
          fileName: `${sender}.json`,
        });
        expect(count).toBe(0);
      }
    } finally {
      await session.close();
    }
    expect(clients).toHaveLength(1);
    expect(fs.readdirSync(path.join(dir, "mail-session-test")).sort()).toEqual(["a@x.cl.json", "b@x.cl.json", "c@x.cl.json"]);
  });
});
