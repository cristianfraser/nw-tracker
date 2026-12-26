import type { ImapFlow } from "imapflow";
import type { MailedCodeDeps } from "./codeMail.js";

/** `at`: seconds from the request. `header`: what IMAP's FROM is matched against, the address alone when left out. */
export type FakeMail = { from: string; header?: string; subject: string; text: string; at: number };
/** One inbox: its mails, or why it does not open. `searches`: whether each search in turn is answered; the last one stays. */
export type FakeInbox = FakeMail[] | Error | { mails: FakeMail[]; searches: boolean[] };

/** Inboxes of synthetic mails over a clock only `sleep` moves: a mail is there once its time has come. */
export function fakeCodeMail(requestedAt: Date, inboxes: FakeInbox[]) {
  const start = requestedAt.getTime();
  let clock = start;
  const locks: unknown[] = [];
  const used: string[] = [];
  let bodies = 0;
  const deps: MailedCodeDeps = {
    now: () => clock,
    sleep: async (ms, wake) => {
      if (!wake.aborted) clock += ms;
    },
    inboxes: inboxes.map((inbox, i) => ({
      address: `inbox${i}@example.com`,
      connect: async () => {
        if (inbox instanceof Error) throw inbox;
        const mails = Array.isArray(inbox) ? inbox : inbox.mails;
        const searches = Array.isArray(inbox) ? [true] : [...inbox.searches];
        const there = () => mails.filter((m) => start + m.at * 1000 <= clock);
        const mailAt = (seq: number): FakeMail => {
          const mail = there()[seq - 1];
          if (!mail) throw new Error(`no mail ${seq}`);
          return mail;
        };
        const client = {
          usable: true,
          getMailboxLock: async (box: string, opts: unknown) => (locks.push([box, opts]), { release: () => undefined }),
          noop: async () => undefined,
          search: async (q: { from: string }) => {
            const answered = searches.length > 1 ? searches.shift() : searches[0];
            return answered === true && there().flatMap((m, n) => ((m.header ?? m.from).toLowerCase().includes(q.from) ? [n + 1] : []));
          },
          fetch: async function* (seqs: number[]) {
            for (const seq of seqs) {
              const m = mailAt(seq);
              yield { seq, envelope: { subject: m.subject, from: [{ address: m.from }] }, internalDate: new Date(start + m.at * 1000), bodyStructure: { type: "text/plain" } };
            }
          },
          fetchOne: async (seq: string) => {
            bodies += 1;
            return { bodyParts: new Map([["text", Buffer.from(mailAt(Number(seq)).text)]]) };
          },
          logout: async () => undefined,
        };
        // Any other command (a flag, a move, a delete) is not there to call: it would throw.
        return new Proxy(client, { get: (t, k) => (used.push(String(k)), Reflect.get(t, k)) }) as unknown as ImapFlow;
      },
    })),
  };
  return { deps, locks, used, waited: () => (clock - start) / 1000, bodies: () => bodies };
}
