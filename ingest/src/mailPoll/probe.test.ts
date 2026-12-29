import type { ImapFlow } from "imapflow";
import { describe, expect, it } from "vitest";
import { MailSession, withMailSession } from "../email/imapSession.js";
import { emptyMailDueState, type InboxPosition, type MailDueState } from "./dueState.js";
import { probeMail, routeMatchesEnvelope, MAIL_PROBE_MAX_UIDS, PROBE_SESSION_OPTIONS, type ProbeRoutes } from "./probe.js";

const NOW = new Date("2026-12-20T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

type FakeMail = { uid: number; from: { name?: string; address?: string }[]; subject: string };

function fakeClient(mails: FakeMail[], opts: { uidValidity?: bigint; gmraw?: Record<string, number[]>; failSearch?: boolean } = {}) {
  const searches: Record<string, unknown>[] = [];
  const fetched: string[] = [];
  const uidNext = Math.max(0, ...mails.map((m) => m.uid)) + 1;
  const client = {
    usable: true,
    capabilities: new Map([["X-GM-EXT-1", true]]),
    mailbox: { uidValidity: opts.uidValidity ?? 1n, uidNext },
    logout: async () => undefined,
    list: async () => [{ specialUse: "\\All", path: "[Gmail]/All Mail" }],
    getMailboxLock: async () => ({ release: () => undefined }),
    search: async (criteria: Record<string, unknown>) => {
      searches.push(criteria);
      if (opts.failSearch) return false;
      return opts.gmraw?.[String(criteria.gmraw)] ?? [];
    },
    fetch: async function* (range: string) {
      fetched.push(range);
      const [lo, hi] = range.split(":").map(Number) as [number, number];
      for (const m of mails.filter((x) => x.uid >= lo && x.uid <= hi)) yield { uid: m.uid, envelope: { from: m.from, subject: m.subject } };
    },
  } as unknown as ImapFlow;
  return { client, searches, fetched, session: new MailSession({ connect: async () => client }) };
}

const ROUTES: ProbeRoutes = {
  "santander-docs": () => [{ stream: null, query: { from: "mensajeria@santander.cl" } }],
  "lider-statements": () => [{ stream: null, query: { from: "estado", subject: "Cuenta" } }],
  "lider-boletas": () => [],
  "fintual-docs": () => [],
  "fintual-certificado": () => [],
  "apple-mail-fetch": () => [],
  "broker-fetch": () => [],
  "transfer-mails": () => [{ stream: "a", query: { gmraw: "from:(x) subject:(wire)" } }],
  "payment-receipt-mails": () => [
    { stream: "b", query: { gmraw: "from:(x) subject:(wire)" } },
    { stream: "c", query: { gmraw: "other" } },
  ],
  "utility-bills": () => [],
  "metlife-receipts": () => [],
  "mortgage-simulations": () => [],
  "term-deposit-mails": () => [],
  "shipment-mails": () => [],
};

type Over = Partial<Pick<MailDueState, "matched" | "handled">> & Partial<InboxPosition>;
const at = (through: number, { matched = {}, handled = {}, ...position }: Over = {}): MailDueState => ({
  ...emptyMailDueState(),
  inboxes: { inbox: { uid_validity: "1", through_uid: through, uid_marks: [{ at: minutesAgo(16), uid: through }], ...position } },
  matched,
  handled,
});
const uidsOf = (state: MailDueState, atom: string) => state.matched[atom]?.mails.map((m) => Number(m.replace(/^inbox /, "")));

describe("probeMail", () => {
  it("the first run records where the mailbox stands and matches nothing", async () => {
    const f = fakeClient([{ uid: 40, from: [{ address: "mensajeria@santander.cl" }], subject: "x" }]);
    const r = await probeMail(f.session, emptyMailDueState(), NOW, ROUTES);
    expect(r.state.inboxes.inbox?.through_uid).toBe(40);
    expect(r.state.inboxes.inbox?.uid_validity).toBe("1");
    expect(r.state.matched).toEqual({});
    expect(f.fetched).toEqual([]);
    expect(f.searches).toEqual([]);
  });

  it("a changed UIDVALIDITY resets to the mailbox's position", async () => {
    const f = fakeClient([{ uid: 5, from: [{ address: "mensajeria@santander.cl" }], subject: "x" }], { uidValidity: 9n });
    const r = await probeMail(f.session, at(300, { matched: { "santander-docs": { since: minutesAgo(1), mails: ["inbox 1"] } } }), NOW, ROUTES);
    expect(r.state.inboxes.inbox?.uid_validity).toBe("9");
    expect(r.state.inboxes.inbox?.through_uid).toBe(5);
    expect(r.scanned).toBe(0);
  });

  it("matches FROM by address and display name, case-insensitively, only above through_uid", async () => {
    const f = fakeClient([
      { uid: 10, from: [{ address: "mensajeria@santander.cl" }], subject: "old" },
      { uid: 11, from: [{ address: "MENSAJERIA@Santander.CL" }], subject: "a" },
      { uid: 12, from: [{ name: "Banco Estado", address: "x@y.cl" }], subject: "b" },
      { uid: 13, from: [{ name: "Mensajeria Santander", address: "noreply@zzz.com" }], subject: "c" },
    ]);
    const routes = { ...ROUTES, "broker-fetch": () => [{ stream: null, query: { from: "banco estado" } }] };
    const r = await probeMail(f.session, at(10), NOW, routes);
    expect(f.fetched).toEqual(["11:13"]);
    expect(r.scanned).toBe(3);
    expect(uidsOf(r.state, "santander-docs")).toEqual([11]);
    expect(uidsOf(r.state, "broker-fetch")).toEqual([12]);
    expect(r.state.inboxes.inbox?.through_uid).toBe(13);
  });

  it("applies a subject filter", async () => {
    const f = fakeClient([
      { uid: 11, from: [{ address: "estadodecuenta@x.cl" }], subject: "Tu CUENTA" },
      { uid: 12, from: [{ address: "estadodecuenta@x.cl" }], subject: "Promo" },
    ]);
    const r = await probeMail(f.session, at(10), NOW, ROUTES);
    expect(uidsOf(r.state, "lider-statements")).toEqual([11]);
  });

  it("does not read more than the cap, but advances", async () => {
    const f = fakeClient([{ uid: MAIL_PROBE_MAX_UIDS + 50, from: [{ address: "mensajeria@santander.cl" }], subject: "x" }]);
    const r = await probeMail(f.session, at(1), NOW, ROUTES);
    expect(f.fetched).toEqual([]);
    expect(r.state.inboxes.inbox?.through_uid).toBe(MAIL_PROBE_MAX_UIDS + 50);
    expect(r.state.matched["santander-docs"]).toBeUndefined();
  });

  it("searches one Gmail query once, from the UID 15 minutes back, and skips known UIDs", async () => {
    const f = fakeClient([{ uid: 30, from: [{ address: "n@n.cl" }], subject: "x" }], { gmraw: { "from:(x) subject:(wire)": [25, 26, 27, 28], other: [26] } });
    const state = at(30, {
      uid_marks: [
        { at: minutesAgo(19), uid: 24 },
        { at: minutesAgo(16), uid: 25 },
        { at: minutesAgo(10), uid: 29 },
      ],
      matched: { "transfer-mails": { since: minutesAgo(5), mails: ["inbox 26"] } },
      handled: { "payment-receipt-mails": [{ mail: "inbox 27", at: minutesAgo(3) }] },
    });
    const r = await probeMail(f.session, state, NOW, ROUTES);
    expect(f.searches).toEqual([
      { gmraw: "from:(x) subject:(wire)", uid: "26:*" },
      { gmraw: "other", uid: "26:*" },
    ]);
    expect(uidsOf(r.state, "transfer-mails")).toEqual([26, 27, 28]);
    expect(uidsOf(r.state, "payment-receipt-mails")).toEqual([26, 28]);
  });

  it("keeps a position per inbox and names each match by its inbox", async () => {
    const santander = (uid: number) => ({ uid, from: [{ address: "mensajeria@santander.cl" }], subject: "x" });
    const gmail = fakeClient([santander(11)]);
    const other = fakeClient([santander(11)]);
    const session = new MailSession({ inboxes: [{ address: "inbox", connect: async () => gmail.client }, { address: "b@x", connect: async () => other.client }] });
    const state = at(10);
    state.inboxes["b@x"] = { uid_validity: "1", through_uid: 11, uid_marks: [] };
    const r = await probeMail(session, state, NOW, ROUTES);
    expect(r.state.matched["santander-docs"]?.mails).toEqual(["inbox 11"]);
    state.inboxes["b@x"].through_uid = 10;
    expect((await probeMail(session, state, NOW, ROUTES)).state.matched["santander-docs"]?.mails).toEqual(["inbox 11", "b@x 11"]);
  });

  it("does not retry an inbox that is down, and saves what the other matched as it is read", async () => {
    const up = fakeClient([{ uid: 11, from: [{ address: "mensajeria@santander.cl" }], subject: "x" }]);
    let connects = 0;
    const saved: MailDueState[] = [];
    const down = async (): Promise<ImapFlow> => {
      connects++;
      // The healthy inbox's state is already saved when the next one is tried.
      expect(saved).toHaveLength(1);
      throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
    };
    const inboxes = [{ address: "inbox", connect: async () => up.client }, { address: "b@x", connect: down }];
    await expect(
      withMailSession((session) => probeMail(session, at(10), NOW, ROUTES, (s) => void saved.push(s)), { ...PROBE_SESSION_OPTIONS, inboxes })
    ).rejects.toThrow(/b@x \(ECONNREFUSED\)/);
    expect(connects).toBe(1);
    expect(uidsOf(saved[0]!, "santander-docs")).toEqual([11]);
  });

  it("a failed search throws instead of reading as no mail", async () => {
    const f = fakeClient([{ uid: 30, from: [{ address: "n@n.cl" }], subject: "x" }], { failSearch: true });
    await expect(probeMail(f.session, at(30), NOW, ROUTES)).rejects.toThrow(/search/);
  });

  it("keeps the marks of the last 20 minutes only", async () => {
    const f = fakeClient([{ uid: 30, from: [{ address: "n@n.cl" }], subject: "x" }]);
    const r = await probeMail(f.session, at(30, { uid_marks: [{ at: minutesAgo(25), uid: 1 }, { at: minutesAgo(2), uid: 29 }] }), NOW, ROUTES);
    expect(r.state.inboxes.inbox?.uid_marks).toEqual([{ at: minutesAgo(2), uid: 29 }, { at: NOW.toISOString(), uid: 30 }]);
  });
});

describe("routeMatchesEnvelope", () => {
  it("never matches a Gmail query route", () => {
    expect(routeMatchesEnvelope({ gmraw: "x" }, { senders: ["x"], subject: "x" })).toBe(false);
  });
});
