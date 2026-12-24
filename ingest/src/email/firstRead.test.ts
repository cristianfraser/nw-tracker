import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchBrokerEmails, resolveBrokerEmailStatePath } from "./fetch.js";
import { firstReadHistoryDays } from "./firstRead.js";
import { MailSession } from "./imapSession.js";
import { DEFAULT_MAIL_WINDOW_DAYS, fetchMailDocuments, type MailSource } from "./mailFetcher.js";

const VAR = "NW_TRACKER_FIRST_READ_HISTORY_DAYS";
const DAY_MS = 86_400_000;

/** A connector whose mailbox holds nothing and records the day each search starts from, in days before now. */
function recordingBox() {
  const sinceDays: number[] = [];
  const connect = async () =>
    ({
      logout: async () => undefined,
      list: async () => [{ specialUse: "\\All", path: "All Mail" }],
      getMailboxLock: async () => ({ release: () => undefined }),
      search: async (query: { since: Date }) => {
        sinceDays.push(Math.round((Date.now() - query.since.getTime()) / DAY_MS));
        return [];
      },
      fetch: async function* () {
        // an empty mailbox
      },
    }) as unknown as ImapFlow;
  return { connect, sinceDays };
}

/** The window of a read: its first search starts a day before it, the candidates stepping around a DST day. */
const firstSearch = (box: { sinceDays: number[] }): number | undefined => {
  const first = box.sinceDays.splice(0)[0];
  return first === undefined ? undefined : first - 1;
};

describe("firstReadHistoryDays", () => {
  it("is unset on an installation that asks for no history", () => {
    expect(firstReadHistoryDays({})).toBeNull();
    expect(firstReadHistoryDays({ [VAR]: " " })).toBeNull();
  });

  it("reads a whole number of days and refuses anything else", () => {
    expect(firstReadHistoryDays({ [VAR]: "1830" })).toBe(1830);
    for (const bad of ["0", "-3", "1.5", "all"]) expect(() => firstReadHistoryDays({ [VAR]: bad })).toThrow(VAR);
  });
});

describe("the first read of a mail source", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "first-read-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  });

  afterEach(() => void vi.unstubAllEnvs());

  const source: MailSource = { label: "test statements", ledger: "santander", query: { from: "a@x.cl" }, kindOf: () => "statement", documents: () => [] };
  const read = async (box: ReturnType<typeof recordingBox>, opts: Parameters<typeof fetchMailDocuments>[2] = {}) => {
    const session = new MailSession({ inboxes: [{ address: "me@x.cl", connect: box.connect }], delaysMs: [] });
    await fetchMailDocuments(session, source, opts);
    await session.close();
    return firstSearch(box);
  };

  it("keeps the usual window where no history is asked for", async () => {
    expect(await read(recordingBox())).toBe(DEFAULT_MAIL_WINDOW_DAYS);
  });

  it("goes back the history days once per inbox, then the usual window", async () => {
    vi.stubEnv(VAR, "1830");
    const box = recordingBox();
    expect(await read(box)).toBe(1830);
    expect(await read(box)).toBe(DEFAULT_MAIL_WINDOW_DAYS);
  });

  it("a dry run does not end the first read, and a window asked for by hand is that window", async () => {
    vi.stubEnv(VAR, "1830");
    const box = recordingBox();
    expect(await read(box, { dryRun: true })).toBe(1830);
    expect(await read(box, { windowDays: 10 })).toBe(10);
    expect(await read(box)).toBe(1830);
  });

  it("a read that fails before its end stays a first read", async () => {
    vi.stubEnv(VAR, "1830");
    const broken = recordingBox();
    const failing = async () =>
      Object.assign(await broken.connect(), {
        fetch: async function* (): AsyncGenerator<never> {
          throw new Error("the mailbox answered nonsense");
        },
        search: async (query: { since: Date }) => {
          broken.sinceDays.push(Math.round((Date.now() - query.since.getTime()) / DAY_MS));
          return [1];
        },
      });
    const session = new MailSession({ inboxes: [{ address: "me@x.cl", connect: failing }], delaysMs: [] });
    await expect(fetchMailDocuments(session, source)).rejects.toThrow("nonsense");
    await session.close();
    expect(await read(recordingBox())).toBe(1830);
  });

  it("the broker mails with no watermark go back the history days, a week without them", async () => {
    const week = recordingBox();
    await fetchBrokerEmails(new MailSession({ inboxes: [{ address: "me@x.cl", connect: week.connect }], delaysMs: [] }));
    expect(firstSearch(week)).toBe(7);
    fs.rmSync(resolveBrokerEmailStatePath(), { force: true });
    vi.stubEnv(VAR, "1830");
    const deep = recordingBox();
    await fetchBrokerEmails(new MailSession({ inboxes: [{ address: "me@x.cl", connect: deep.connect }], delaysMs: [] }));
    expect(firstSearch(deep)).toBe(1830);
  });
});
