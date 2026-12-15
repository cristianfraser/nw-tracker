import type { ImapFlow } from "imapflow";
import { describe, expect, it } from "vitest";
import { BROKER_EMAIL_SENDERS, searchBrokerEmails } from "./fetch.js";

function fakeClient(mails: { uid: number; from: string; subject: string }[]) {
  const searches: Record<string, unknown>[] = [];
  const client = {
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
          envelope: { messageId: `<${m.uid}@x>`, subject: m.subject, date: new Date("2026-12-14T15:00:00Z"), from: [{ address: m.from }] },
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
    const emails = await searchBrokerEmails(box.client, new Date("2026-12-15T12:00:00Z"));
    expect(box.searches).toEqual([{ or: BROKER_EMAIL_SENDERS.map((from) => ({ from })), since: new Date("2026-12-14T12:00:00Z") }]);
    expect(emails.map((e) => [e.message_id, e.sender, e.subject])).toEqual([
      ["<4@x>", "hola@fintual.com", "Recibimos tu depósito"],
      ["<9@x>", "racional@racional.cl", "Compraste VOO"],
    ]);
  });

  it("costs the two DST-safe searches when nothing is new, not eight", async () => {
    const box = fakeClient([]);
    expect(await searchBrokerEmails(box.client, new Date("2026-12-15T12:00:00Z"))).toEqual([]);
    expect(box.searches).toHaveLength(2);
  });
});
