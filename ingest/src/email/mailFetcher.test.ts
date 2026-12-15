import type { ImapFlow } from "imapflow";
import { describe, expect, it } from "vitest";
import { isImapConnectionError } from "./imapSession.js";
import { searchMailSince, withAllMail } from "./mailFetcher.js";

/** A client whose searches answer `answer` (per SINCE day, else empty) and are counted. */
function fakeClient(answer: (since: string) => number[] | false = () => [], usable = true) {
  const searches: Record<string, unknown>[] = [];
  let lists = 0;
  const client = {
    usable,
    async search(query: Record<string, unknown>) {
      searches.push(query);
      return answer((query.since as Date).toISOString().slice(0, 10));
    },
    async list() {
      lists++;
      return [{ specialUse: "\\All", path: "[Gmail]/All Mail" }];
    },
    getMailboxLock: async () => ({ release: () => undefined }),
  };
  return { client: client as unknown as ImapFlow, searches, lists: () => lists };
}

describe("DST-safe SINCE", () => {
  it("asks the day before when the first day answers nothing, and stops at the first answer", async () => {
    const blind = fakeClient((day) => (day === "2026-09-06" ? [] : [7]));
    expect(await searchMailSince(blind.client, { from: "a@x.cl" }, new Date("2026-09-07T12:00:00Z"))).toEqual([7]);
    expect(blind.searches.map((q) => q.since)).toEqual([new Date("2026-09-06T12:00:00Z"), new Date("2026-09-05T12:00:00Z")]);
    const found = fakeClient(() => [3]);
    await searchMailSince(found.client, { from: "a@x.cl" }, new Date("2026-09-07T12:00:00Z"));
    expect(found.searches).toHaveLength(1);
  });

  it("counts nothing only after both days answered nothing", async () => {
    const box = fakeClient();
    expect(await searchMailSince(box.client, { from: "a@x.cl" }, new Date("2026-12-15T12:00:00Z"))).toEqual([]);
    expect(box.searches.map((q) => q.since)).toEqual([new Date("2026-12-14T12:00:00Z"), new Date("2026-12-13T12:00:00Z")]);
  });

  it("throws on a failed search instead of reading it as no mail", async () => {
    await expect(searchMailSince(fakeClient(() => false).client, { from: "a@x.cl" }, new Date("2026-12-15T12:00:00Z"))).rejects.toThrow(/failed/);
  });

  it("reports a search that failed with the connection as a connection error, so the session reruns it", async () => {
    const err = await searchMailSince(fakeClient(() => false, false).client, { from: "a@x.cl" }, new Date("2026-12-15T12:00:00Z")).catch((e: unknown) => e);
    expect(isImapConnectionError(err)).toBe(true);
  });
});

describe("withAllMail", () => {
  it("lists the mailboxes once per connection, and again on a new one", async () => {
    const first = fakeClient();
    for (let i = 0; i < 3; i++) await withAllMail(first.client, async () => undefined);
    expect(first.lists()).toBe(1);
    const second = fakeClient();
    await withAllMail(second.client, async () => undefined);
    expect(second.lists()).toBe(1);
  });
});
