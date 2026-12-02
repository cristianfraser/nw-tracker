import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MailSession, withMailSession } from "./imapSession.js";
import { archiveMails } from "./mailFetcher.js";

function failure(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(code), { code, ...extra });
}

type FakeClient = { id: number; loggedOut: boolean } & Record<string, unknown>;

/** A connector that counts connects; every client answers an empty All Mail. */
function fakeConnector() {
  const clients: FakeClient[] = [];
  const connect = async () => {
    const client: FakeClient = {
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
