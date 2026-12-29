import { exchangeAccountHistoryKind, type ExchangeAccountHistoryApplyDetails, type ExchangeAccountHistoryPayload, type ExchangeEvent, type IngestResult } from "nw-tracker-contracts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ClassifiedStepError } from "../stepFailure.js";
import { RawReading } from "../rawReadings.js";
import { BUDA_API_ORIGIN, BUDA_READING, budaReader, budaSignature, budaSite, type BudaDeps } from "./apiClient.js";
import { budaCredentials, gapsNotInFiles, importBudaApi } from "./apiImport.js";
import { checkBalances } from "./feeReadings.js";
import { budaHistoryPayload, readHistoryCsv, readTradeDetails } from "./history.js";

const VECTOR = "55f079350ee68ec0c3e6ab1e1756378db54f0cef10b2cbce390845e632027c00c5214861fac6d5f6fead297748e0cf72";
const CREDENTIALS = { key: "synthetic-key", secret: "synthetic-secret" };
const NOW = 1_900_000_000_000;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-buda-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
let readings = 0;
const readerOf = (deps: BudaDeps) => budaReader(budaSite(CREDENTIALS, RawReading.live(BUDA_READING, new Date(NOW + (readings += 1))), deps));

type Item = Record<string, unknown>;
type Lists = Record<string, Item[]>;

const order = (id: number, market: string, type: "Bid" | "Ask", created_at: string, units: string, total: string, fee: [string, string], more: Item = {}): Item => {
  const [base, quote] = market.split("-");
  return {
    id, type, state: "traded", created_at, market_id: market, fee_currency: fee[1], price_type: "market", client_id: null, order_type: "market", limit: null,
    amount: ["0.0", base], original_amount: [units, base], traded_amount: [units, base], total_exchanged: [total, quote], paid_fee: fee, ...more,
  };
};
const quick = (id: number, type: "bid" | "ask", created_at: string, units: string, total: string, fee: [string, string], more: Item = {}): Item => ({
  id, market_id: "BTC-CLP", account_id: 1, order_type: type, state: "confirmed", rejection_reason: null, base_currency: "BTC", quote_currency: "CLP",
  base_amount: [units, "BTC"], quote_amount: [total, "CLP"], fee, quotation_incomplete: false, trade_order_id: 9_000 + id, created_at, ...more,
});
const transfer = (id: string | number, currency: string, created_at: string, amount: string, more: Item = {}): Item => ({ id, created_at, amount: [amount, currency], currency, fee: ["0.0", currency], state: "confirmed", ...more });

/** The same account as the files of `history.test.ts`; the clock of Chile is four hours behind UTC in May. */
const LISTS: Lists = {
  "markets/btc-clp/orders": [],
  "markets/eth-clp/orders": [
    order(12, "ETH-CLP", "Ask", "2031-05-05T04:10:00.123Z", "0.1", "60000.0", ["480.0", "CLP"]),
    order(11, "ETH-CLP", "Bid", "2031-05-04T05:05:09.368Z", "0.5", "300000.0", ["0.004", "ETH"]),
    order(10, "ETH-CLP", "Bid", "2031-05-03T05:05:09.368Z", "0.0", "0.0", ["0.0", "ETH"], { state: "canceled" }),
  ],
  "markets/eth-btc/orders": [order(13, "ETH-BTC", "Bid", "2031-05-08T13:00:01.000Z", "0.1", "0.01", ["0.0008", "ETH"])],
  reserved_price_orders: [quick(7, "bid", "2031-05-06T16:30:00.000Z", "0.002", "10000.0", ["80.0", "CLP"]), quick(5, "bid", "2031-05-04T16:30:00.000Z", "0.02", "100000.0", ["800.0", "CLP"]), quick(4, "bid", "2031-05-04T16:20:00.000Z", "0.02", "100000.0", ["800.0", "CLP"], { state: "rejected", trade_order_id: null })],
  "currencies/clp/deposits": [transfer("a1", "CLP", "2031-05-02T15:00:00.000Z", "456789.0"), transfer("a0", "CLP", "2031-05-01T15:00:00.000Z", "999.0", { state: "rejected" })],
  "currencies/clp/withdrawals": [transfer(1, "CLP", "2031-05-15T03:59:59.000Z", "50000.0")],
  "currencies/btc/deposits": [],
  "currencies/btc/withdrawals": [],
  "currencies/eth/deposits": [transfer("e1", "ETH", "2031-05-12T15:00:00.000Z", "0.19")],
  "currencies/eth/withdrawals": [transfer(3, "ETH", "2031-05-10T15:00:00.000Z", "0.05", { fee: ["0.002", "ETH"] }), transfer(2, "ETH", "2031-05-09T15:00:00.000Z", "0.2", { fee: ["0.002", "ETH"] })],
};
const BALANCES = { CLP: "55429.0", BTC: "0.012", ETH: "0.4312" };
/** The clock of a run: the events above are days old, or a year. */
const SOON = new Date("2031-05-20T15:00:00Z");
const LATER = new Date("2032-06-01T15:00:00Z");

const readingsDir = () => path.join(root, "buda-readings");
const kept = () => (fs.existsSync(readingsDir()) ? fs.readdirSync(readingsDir()).sort() : []);

type Request = { url: string; init: RequestInit };
/** An exchange that answers as the documentation does. `respond` answers a request before it, or null. */
function exchange(o: { lists?: Lists; balances?: Record<string, string> | (() => Record<string, string>); respond?: (path: string, n: number) => Response | Error | null } = {}) {
  const requests: Request[] = [];
  const waits: number[] = [];
  let clock = NOW;
  const lists = { ...LISTS, ...o.lists };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const deps: BudaDeps = {
    now: () => clock,
    wait: async (ms) => { waits.push(ms); clock += ms; },
    fetch: async (url, init) => {
      requests.push({ url, init });
      const { pathname, searchParams } = new URL(url);
      const endpoint = pathname.replace("/api/v2/", "");
      const early = o.respond?.(endpoint, requests.length);
      if (early instanceof Error) throw early;
      if (early) return early;
      if (endpoint === "balances") {
        const balances = typeof o.balances === "function" ? o.balances() : (o.balances ?? BALANCES);
        return json({ balances: Object.entries(balances).map(([id, amount]) => ({ id, amount: [amount, id] })) });
      }
      if (endpoint === "markets") return json({ markets: ["BTC-CLP", "ETH-CLP", "ETH-BTC"].map((id) => ({ id, base_currency: id.slice(0, 3), quote_currency: id.slice(4) })) });
      const items = lists[endpoint];
      if (!items) return new Response("{}", { status: 404 });
      const [page, per] = [Number(searchParams.get("page")), Number(searchParams.get("per"))];
      const name = endpoint.split("/").at(-1) ?? "";
      return json({ [name]: items.slice((page - 1) * per, page * per), meta: { current_page: page, total_count: items.length, total_pages: Math.ceil(items.length / per) } });
    },
  };
  return { deps, requests, waits };
}

const NO_GAPS: ExchangeAccountHistoryApplyDetails["gaps"] = { sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] };
const answer = (gaps = NO_GAPS, more: Partial<ExchangeAccountHistoryApplyDetails> = {}) => ({ details: { accounts_created: [], written: {}, on_file: 0, new_events: [], fees_added: [], differing: [], gaps, ...more } }) as unknown as IngestResult;

async function run(x: ReturnType<typeof exchange>, o: { apply?: boolean; gaps?: typeof NO_GAPS; files?: ExchangeAccountHistoryPayload; now?: Date; scheduled?: boolean; stored?: boolean; refused?: boolean; details?: Partial<ExchangeAccountHistoryApplyDetails> } = {}) {
  const sent: { payload: ExchangeAccountHistoryPayload; dry: boolean }[] = [];
  const lines: string[] = [];
  const out = await importBudaApi({
    apply: o.apply ?? true, now: new Date((o.now ?? SOON).getTime() + (readings += 1)), ...(o.scheduled ? { scheduled: true } : {}), ...(o.stored ? { stored: true } : {}),
    credentials: () => { if (o.stored) throw new Error("the key was read"); return CREDENTIALS; }, deps: x.deps, files: () => o.files ?? null, print: (l) => lines.push(l),
    send: async (payload, dry) => { sent.push({ payload: exchangeAccountHistoryKind.payload.parse(payload) as ExchangeAccountHistoryPayload, dry }); if (o.refused) throw new Error("refused"); return answer(o.gaps, o.details); },
  });
  return { ...out, sent, text: lines.join("\n"), events: sent[0]?.payload.events ?? [] };
}
const failure = (r: { result: { problems?: string[] } }) => r.result.problems?.join("\n") ?? "";

describe("the client of Buda's API", () => {
  it("signs the method, the path with its query and the nonce", () => {
    // Computed with openssl dgst -sha384 -hmac.
    expect(budaSignature("synthetic-secret", "/api/v2/balances", "1900000000000000")).toBe(VECTOR);
  });

  it("makes GET requests without a body to the one host, each signed for exactly what it asks, with a nonce that grows", async () => {
    const x = exchange();
    await run(x);
    expect(Object.keys(readerOf(x.deps)).sort()).toEqual(["all", "one"]);
    let last = 0;
    for (const { url, init } of x.requests) {
      expect(Object.keys(init).sort()).toEqual(["headers", "method", "redirect", "signal"]);
      expect([init.method, init.redirect]).toEqual(["GET", "manual"]);
      expect(url.startsWith(`${BUDA_API_ORIGIN}/api/v2/`)).toBe(true);
      const headers = new Headers(init.headers);
      const nonce = headers.get("X-SBTC-NONCE") ?? "";
      expect(headers.get("X-SBTC-APIKEY")).toBe(CREDENTIALS.key);
      expect(headers.get("X-SBTC-SIGNATURE")).toBe(budaSignature(CREDENTIALS.secret, url.slice(BUDA_API_ORIGIN.length), nonce));
      expect(Number(nonce)).toBeGreaterThan(last);
      last = Number(nonce);
    }
    // Under the 375 a minute of a key.
    expect(x.waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual((x.requests.length - 1) * 160);
  });

  const item = z.object({ id: z.number() });
  const whole = (n: number) => ({ items: Array.from({ length: n }, (_, id) => ({ id })), odd: [], unserved: null });
  it("reads every page, and again when the list grew under it", async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }));
    const many = exchange({ lists: { "markets/btc-clp/orders": ids(650) } });
    expect(await readerOf(many.deps).all("markets/btc-clp/orders", "orders", item)).toEqual(whole(650));
    expect(many.requests.map((r) => new URL(r.url).search)).toEqual(["?page=1&per=300", "?page=2&per=300", "?page=3&per=300"]);
    const page = (from: number, to: number, total: number, n: number) => new Response(JSON.stringify({ orders: ids(to).slice(from), meta: { current_page: n, total_count: total, total_pages: 2 } }));
    const grown = exchange({ lists: { "markets/btc-clp/orders": ids(301) }, respond: (_p, n) => (n === 1 ? page(0, 300, 300, 1) : n === 2 ? page(299, 301, 301, 2) : null) });
    expect(await readerOf(grown.deps).all("markets/btc-clp/orders", "orders", item)).toEqual(whole(301));
    const never = exchange({ respond: (_p, n) => page(0, 2, n, 1) });
    await expect(readerOf(never.deps).all("markets/btc-clp/orders", "orders", item)).rejects.toThrow(/answers as page|do not add up/);
  });

  it("tries again what passes by itself, a full minute after too many requests, and gives up as transient", async () => {
    const x = exchange({ respond: (_p, n) => (n === 1 ? new TypeError("fetch failed") : n === 2 ? new Response("", { status: 503 }) : n === 3 ? new Response("", { status: 429 }) : null) });
    await readerOf(x.deps).all("markets/btc-clp/orders", "orders", item);
    expect(x.requests).toHaveLength(4);
    expect(new Set(x.requests.map((r) => new Headers(r.init.headers).get("X-SBTC-SIGNATURE"))).size).toBe(4);
    expect(x.waits).toContain(61_000);
    const down = exchange({ respond: () => new Response("", { status: 500 }) });
    const r = await run(down);
    expect(r).toMatchObject({ exitCode: 1, sent: [], result: { failure_class: { class: "transient" } } });
    expect(down.requests).toHaveLength(4);
  });
});

describe("fetch:buda", () => {
  it("states the account as its files do, but for the ids and the network fee", async () => {
    const r = await run(exchange());
    expect(r).toMatchObject({ exitCode: 0, notices: [] });
    const csv = ["date,kind,status,coin,coin_amount,clp", "2031-05-14,retiro_clp,Transferido,,,50000", "2031-05-12,coin_in,Abonado,ETH,0.19,", "2031-05-10,coin_out,Transferido,ETH,0.05,", "2031-05-09,coin_out,Transferido,ETH,0.2,", "2031-05-08,coin_swap,Confirmada,ETH,0.1,", "2031-05-06,buy,Ejecutada,BTC,0.002,10080", "2031-05-05,sell,Ejecutada,ETH,0.1,59520", "2031-05-04,buy,Ejecutada,BTC,0.02,100800", "2031-05-04,buy,Confirmada,ETH,0.5,300000", "2031-05-02,abono_clp,Abonado,,,456789"].join("\n");
    const rows = ["Compra mercado ETH/BTC|0,1 ETH||0,0008 ETH|0,1|5/8/2031, 9:00:01 AM|order-13", "Compra BTC|0,002 BTC|$10.080|$80|$5.000.000|5/6/2031, 12:30:00 PM|quick-7", "Venta limit ETH/CLP|0,1 ETH|$59.520|$480|$600.000|5/5/2031, 12:10:00 AM|order-12", "Compra BTC|0,02 BTC|$100.800|$800|$5.000.000|5/4/2031, 12:30:00 PM|quick-5", "Compra mercado ETH/CLP|0,5 ETH|$300.000|0,004 ETH|$600.000|5/4/2031, 1:05:09 AM|order-11"];
    const files = budaHistoryPayload(readHistoryCsv(csv).rows, readTradeDetails([{ name: "d", text: JSON.stringify({ source: "synthetic", columns: ["type", "amount", "clp", "fee", "price", "created_at", "id"], rows }) }]));
    // Amounts are compared as numbers: the API prints «480.0».
    const plain = (events: ExchangeEvent[]): unknown => JSON.parse(JSON.stringify(events), (_k, v: unknown) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v));
    expect(plain(r.events)).toEqual(plain(files.events.map((e) => (e.type === "coin_send" ? { ...e, network_fee: "0.002" } : e))));
  });

  it("dates an event by the clock of Chile, past midnight in UTC", async () => {
    const r = await run(exchange());
    // 03:59:59 UTC of the 15th.
    expect(r.events.at(-1)).toMatchObject({ type: "cash_withdrawal", day: "2031-05-14" });
  });

  it("writes nothing without --apply, and says so", async () => {
    const r = await run(exchange(), { apply: false });
    expect(r.sent.map((s) => s.dry)).toEqual([true]);
    expect(r.text).toMatch(/10 settled event\(s\)/);
    expect(r.text).toMatch(/nothing written/);
    expect(r.result.inserted).toBe(0);
  });

  it("leaves a pending event out until it settles", async () => {
    const pending = transfer("a2", "CLP", "2031-05-20T15:00:00.000Z", "1000.0", { state: "pending_confirmation" });
    const deposits = LISTS["currencies/clp/deposits"] ?? [];
    const before = await run(exchange({ lists: { "currencies/clp/deposits": [pending, ...deposits] } }));
    expect(before.exitCode).toBe(0);
    expect(before.events).toHaveLength(10);
    expect(before.text).toMatch(/1 not settled yet.*deposit of clp a2/);
    const after = await run(exchange({ lists: { "currencies/clp/deposits": [{ ...pending, state: "confirmed" }, ...deposits] }, balances: { ...BALANCES, CLP: "56429.0" } }));
    expect(after.events).toHaveLength(11);
    // An order filled in part moved the balance already, and is an event once it ends.
    const resting = order(14, "ETH-CLP", "Bid", "2031-05-16T13:00:00.000Z", "0.05", "30000.0", ["0.0004", "ETH"], { state: "pending" });
    const partly = await run(exchange({ lists: { "markets/eth-clp/orders": [resting, ...(LISTS["markets/eth-clp/orders"] ?? [])] }, balances: { ...BALANCES, CLP: "25429.0", ETH: "0.4808" } }));
    expect(partly).toMatchObject({ exitCode: 0 });
    expect(partly.events).toHaveLength(10);
  });

  it("takes a quick order and the market order it names as one trade", async () => {
    const same = order(9_005, "BTC-CLP", "Bid", "2031-05-04T16:30:01.000Z", "0.02", "100000.0", ["0.0", "BTC"]);
    expect((await run(exchange({ lists: { "markets/btc-clp/orders": [same] } }))).events).toHaveLength(10);
    const other = { ...same, type: "Ask" };
    const odd = await run(exchange({ lists: { "markets/btc-clp/orders": [other] } }));
    expect(odd.events).toHaveLength(10);
    expect(failure(odd)).toMatch(/1 recent.*order 9005.*another trade/);
  });

  it("does nothing without a key, and fails with half of one", async () => {
    const none = await importBudaApi({ apply: true, credentials: () => budaCredentials(() => null), send: () => Promise.reject(new Error("sent")), print: () => {} });
    expect(none).toEqual({ exitCode: 0, result: { nothing_to_do: "no Buda API key stored" }, notices: null, judged: [] });
    const half = await importBudaApi({ apply: true, credentials: () => budaCredentials((_s, account) => (account === "api-key" ? "k" : null)), print: () => {} });
    expect(half).toMatchObject({ exitCode: 1, notices: null, result: { failure_class: { class: "needs_owner", kind: "not_set_up" } } });
  });

  it.each([401, 403])("stops at the first answer that refuses the key (HTTP %i), as its owner's to fix", async (status) => {
    const x = exchange({ respond: () => new Response(JSON.stringify({ message: CREDENTIALS.key }), { status }) });
    const r = await run(x);
    expect(x.requests).toHaveLength(1);
    expect(r).toMatchObject({ exitCode: 1, sent: [], notices: null, result: { failure_class: { class: "needs_owner", kind: "api_key_rejected" } } });
    expect(failure(r)).toMatch(/read-only key.*npm run setup:buda/);
  });

  it.each<[string, Parameters<typeof exchange>[0], RegExp]>([
    ["an answer that is not JSON", { respond: () => new Response("<html>12345</html>") }, /not JSON/],
    ["a redirect", { respond: () => new Response(null, { status: 302 }) }, /HTTP 302/],
    ["an answer without its list", { respond: (path) => (path === "reserved_price_orders" ? new Response(JSON.stringify({ orders: 12345 })) : null) }, /reserved_price_orders: the answer is not/],
  ])("sends nothing at %s, and repeats none of it", async (_what, o, message) => {
    const r = await run(exchange(o));
    expect(r).toMatchObject({ exitCode: 1, sent: [], notices: null });
    expect(failure(r)).toMatch(message);
    expect(r.text).not.toMatch(/12345/);
  });

  const clpDeposit = (more: Item) => ({ lists: { "currencies/clp/deposits": [transfer("a1", "CLP", "2031-05-02T15:00:00.000Z", "456789.0", more)] } });
  it.each<[string, Parameters<typeof exchange>[0], RegExp, number]>([
    ["an unknown state", clpDeposit({ state: "reviewing" }), /clp\/deposits a1: not as documented \(state/, 9],
    ["an amount that is no text", clpDeposit({ amount: [456789, "CLP"] }), /clp\/deposits a1: not as documented \(amount/, 9],
    ["no id", clpDeposit({ id: null }), /clp\/deposits \(no id\): not as documented \(id/, 9],
    ["a traded order that traded nothing", { lists: { "markets/eth-clp/orders": [order(20, "ETH-CLP", "Bid", "2031-05-08T13:00:01.000Z", "0.0", "0.0", ["0.0", "ETH"]), ...(LISTS["markets/eth-clp/orders"] ?? [])] } }, /order 20.*no coins traded/, 10],
    ["a coin the app does not know", { balances: { ...BALANCES, DOGE: "5.0" }, lists: { "currencies/doge/deposits": [transfer("d1", "DOGE", "2031-05-02T15:00:00.000Z", "5.0")], "currencies/doge/withdrawals": [] } }, /does not know the coin «doge»/, 10],
    ["a deposit with a fee", { lists: { "currencies/clp/deposits": [transfer("a3", "CLP", "2031-05-03T15:00:00.000Z", "7.0", { fee: ["1.0", "CLP"] }), ...(LISTS["currencies/clp/deposits"] ?? [])] }, balances: { ...BALANCES, CLP: "55436.0" } }, /no place for one/, 10],
    ["a fee in another currency", { lists: { "currencies/eth/withdrawals": [transfer(9, "ETH", "2031-05-09T16:00:00.000Z", "0.2", { fee: ["0.002", "BTC"] }), ...(LISTS["currencies/eth/withdrawals"] ?? [])] }, balances: { ...BALANCES, ETH: "0.4312" } }, /an amount in btc, not in eth/, 10],
  ])("holds %s alone, by name, and sends what is right without it", async (_what, o, message, events) => {
    const r = await run(exchange(o));
    expect(r.exitCode).toBe(1);
    expect(failure(r)).toMatch(message);
    expect(failure(r)).not.toMatch(/456789/);
    expect(r.events).toHaveLength(events);
    // A year later it is a gap of the history: named in the notice, and no failure.
    const later = await run(exchange(o), { now: LATER });
    expect(later).toMatchObject({ exitCode: 0 });
    expect(later.result.problems).toBeUndefined();
    expect(later.events).toHaveLength(events);
    expect(later.notices?.find((n) => n.subject === "api-buda")?.facts?.join("\n")).toMatch(message);
  });

  it("reads on without a list Buda does not give, and says which", async () => {
    const x = exchange({ respond: (path) => (path === "markets/eth-btc/orders" ? new Response("{}", { status: 404 }) : null), lists: { "markets/eth-btc/orders": [] }, balances: { ...BALANCES, BTC: "0.022", ETH: "0.332" } });
    const unused = await run(x);
    expect(unused).toMatchObject({ exitCode: 0, notices: [], result: { logged: [expect.stringMatching(/eth-btc\/orders \(HTTP 404\)/)] } });
    expect(unused.events).toHaveLength(9);
    // One that did move something: the balances say so.
    const used = await run(exchange({ respond: (path) => (path === "markets/eth-btc/orders" ? new Response("{}", { status: 403 }) : null) }));
    expect(used.notices?.map((n) => n.subject.replace(/-[0-9a-f]{12}$/, ""))).toEqual(["balance-buda-btc", "balance-buda-eth"]);
    expect(used.notices?.[0]?.text).toMatch(/BTC does not make its balance.*eth-btc\/orders \(HTTP 403\)/);
  });

  it("states a balance the history does not make once per difference, and one no event explains", async () => {
    const subjects = async (eth: string, more: Record<string, string> = {}) => (await run(exchange({ balances: { ...BALANCES, ETH: eth, ...more } }), { now: LATER })).notices?.map((n) => n.subject).filter((n) => n.startsWith("balance-"));
    const first = await subjects("0.9");
    expect(first).toHaveLength(1);
    expect(await subjects("0.9")).toEqual(first);
    expect(await subjects("0.8")).not.toEqual(first);
    expect(await subjects(BALANCES.ETH, { DOGE: "5.0" })).toHaveLength(1);
  });

  it("tells the server that the schedule sent it, and waits for the first --apply without a failure", async () => {
    expect((await run(exchange())).sent[0]?.payload.unattended).toBeUndefined();
    const r = await run(exchange(), { scheduled: true, details: { waiting_for_first_apply: true } });
    expect(r.sent[0]?.payload.unattended).toBe(true);
    expect(r).toMatchObject({ exitCode: 0, notices: [{ subject: "api-buda-first-apply" }], result: { nothing_to_do: expect.stringMatching(/waiting for you/) } });
    expect(r.text).toMatch(/fetch:buda -w nw-tracker-ingest -- --apply/);
  });

  it("names what it would write in a dry run", async () => {
    const r = await run(exchange(), { apply: false, details: { new_events: [{ day: "2031-05-09", type: "coin_send", asset: "eth", amount: "0.2" }], fees_added: [{ day: "2031-05-10", coin: "eth", units: "0.05", fee: "0.002" }] } });
    expect(r.text).toMatch(/to write: the network fee of 0\.002 of the 0\.05 ETH sent on 2031-05-10/);
    expect(r.text).toMatch(/to write: 2031-05-09 sent 0\.2 ETH/);
  });

  it("tells the key, the secret and the signature to nobody", async () => {
    const leaks = [
      exchange(),
      exchange({ respond: () => new Response(JSON.stringify(CREDENTIALS), { status: 403 }) }),
      exchange({ respond: () => new TypeError(`Headers.append: "${CREDENTIALS.key}" is an invalid header value`, { cause: new Error(CREDENTIALS.secret) }) }),
      exchange({ respond: () => new Response(JSON.stringify({ balances: CREDENTIALS.secret })) }),
    ];
    const logged: string[] = [];
    const spies = [process.stdout, process.stderr].map((s) => ({ s, write: s.write.bind(s) }));
    const { log } = console;
    for (const { s } of spies) s.write = ((chunk: unknown) => (logged.push(String(chunk)), true)) as typeof s.write;
    console.log = (...args: unknown[]) => void logged.push(args.join(" "));
    const said: string[] = [];
    try {
      for (const x of leaks) {
        const r = await run(x);
        said.push(r.text, JSON.stringify(r.result), JSON.stringify(r.notices));
        said.push(...x.requests.map((q) => q.url));
        const all = [...said, ...logged].join("\n");
        for (const secret of [CREDENTIALS.key, CREDENTIALS.secret, ...x.requests.map((q) => new Headers(q.init.headers).get("X-SBTC-SIGNATURE") ?? "")]) expect(all.includes(secret)).toBe(false);
      }
      const thrown = await run(exchange(), { gaps: null as never });
      expect(thrown.exitCode).toBe(1);
    } finally {
      for (const { s, write } of spies) s.write = write;
      console.log = log;
    }
    expect(logged.join("")).toMatch(/no answer, trying again/);
  });
});

describe("a fee and its amount", () => {
  const ofId = (r: { events: ExchangeEvent[] }, id: string) => r.events.find((e) => e.type === "trade" && e.trade_id === id);
  const sent = (r: { events: ExchangeEvent[] }) => r.events.find((e) => e.type === "coin_send");

  it("are apart in every kind of event: the fee left besides", async () => {
    const lists = { reserved_price_orders: [quick(6, "ask", "2031-05-10T16:00:00.000Z", "0.005", "25000.0", ["0.0001", "BTC"]), ...(LISTS.reserved_price_orders ?? [])] };
    const r = await run(exchange({ lists, balances: { ...BALANCES, CLP: "80429.0", BTC: "0.0069" } }));
    expect(r).toMatchObject({ exitCode: 0, notices: [] });
    expect(sent(r)).toMatchObject({ units: "0.2", network_fee: "0.002" });
    expect(ofId(r, "quick-5")).toMatchObject({ paid: { amount: "100800" }, price: "5000000" });
    expect(ofId(r, "quick-6")).toMatchObject({ units: "0.0051", paid: { amount: "0.0051" }, received: { amount: "25000" }, price: "5000000" });
    expect(ofId(r, "order-11")).toMatchObject({ paid: { amount: "300000" }, received: { amount: "0.496" } });
    expect(ofId(r, "order-12")).toMatchObject({ paid: { amount: "0.1" }, received: { amount: "59520" } });
  });

  it("are sent when the account has only one of its kind", async () => {
    const lists: Lists = { ...Object.fromEntries(Object.keys(LISTS).map((k) => [k, []])), "currencies/clp/deposits": LISTS["currencies/clp/deposits"] ?? [], reserved_price_orders: [quick(5, "bid", "2031-05-04T16:30:00.000Z", "0.02", "100000.0", ["800.0", "CLP"])] };
    const r = await run(exchange({ lists, balances: { CLP: "355989.0", BTC: "0.02" } }));
    expect(r).toMatchObject({ exitCode: 0, notices: [] });
    expect(r.events).toHaveLength(2);
  });

  it("stay so against a balance that says otherwise, which is reported", async () => {
    // The balance with both withdrawal fees inside their amounts, and one that nothing explains.
    for (const [balance, difference] of [["0.4352", "ETH: -0.004"], ["0.5", "ETH: -0.0688"]] as const) {
      const r = await run(exchange({ balances: { ...BALANCES, ETH: balance } }));
      expect(r.events).toHaveLength(10);
      expect(sent(r)).toMatchObject({ units: "0.2", network_fee: "0.002" });
      expect(r.notices).toMatchObject([{ text: expect.stringMatching(/ETH does not make its balance/), facts: [difference] }]);
      expect(r.text).toMatch(/ETH: the history and the balance differ by/);
    }
  });

  it("are sent while the balance moves, which says nothing until it stands still", async () => {
    let n = 0;
    const r = await run(exchange({ balances: () => ({ ...BALANCES, ETH: n++ === 0 ? "0.4" : "0.39" }) }));
    expect(r).toMatchObject({ exitCode: 0, notices: [] });
    expect(r.events).toHaveLength(10);
    expect(r.judged).not.toContain("balance-buda-eth-");
    expect(r.text).toMatch(/ETH: its balance was moving/);
  });

  it("holds a balance to its history though no event moved it", () => {
    expect(checkBalances([], new Map([["doge", "5"], ["eth", "0"]]), new Set())).toEqual([{ currency: "doge", closes: false, difference: "-5", moving: false }]);
  });
});

describe("an event the app cannot state", () => {
  const withFee = transfer("a3", "CLP", "2031-05-03T15:00:00.000Z", "7.0", { fee: ["1.0", "CLP"] });
  const incomplete = quick(8, "bid", "2031-05-07T16:30:00.000Z", "0.001", "5000.0", ["40.0", "CLP"], { quotation_incomplete: true });
  const ended = order(21, "ETH-CLP", "Bid", "2031-05-08T14:00:00.000Z", "0.01", "6000.0", ["0.00008", "ETH"], { state: "canceled" });
  const unknown = transfer("a4", "CLP", "2031-05-03T16:00:00.000Z", "9.0", { state: "reviewing" });
  const lists = { "currencies/clp/deposits": [unknown, withFee, ...(LISTS["currencies/clp/deposits"] ?? [])], reserved_price_orders: [incomplete, ...(LISTS.reserved_price_orders ?? [])], "markets/eth-clp/orders": [ended, ...(LISTS["markets/eth-clp/orders"] ?? [])] };

  it("goes beside the others as far as its facts are known, to be looked for on file", async () => {
    const r = await run(exchange({ lists }));
    expect(r.events).toHaveLength(10);
    const held = r.sent[0]?.payload.held ?? [];
    expect(held).toHaveLength(3);
    expect(held).toContainEqual({ type: "cash_deposit", day: "2031-05-03", amount: 7, currency: "clp" });
    expect(held.flatMap((e) => (e.type === "trade" ? [[e.trade_id, e.paid.amount]] : [])).sort()).toEqual([["order-21", "6000"], ["quick-8", "5040"]]);
    expect((await run(exchange())).sent[0]?.payload).not.toHaveProperty("held");
  });

  it("is not open once it is on file, however recent; one that is not is named", async () => {
    for (const now of [SOON, LATER]) {
      const all = await run(exchange({ lists }), { now, details: { held_on_file: [0, 1, 2] } });
      const said = `${failure(all)}\n${all.notices?.flatMap((n) => n.facts ?? []).join("\n") ?? ""}`;
      expect(said).toMatch(/deposits a4/);
      expect(said).not.toMatch(/a3|order 21|quick order 8/);
      expect(all.text).toMatch(/3 of the held event\(s\) on file already/);
      const none = await run(exchange({ lists }), { now, details: { held_on_file: [] } });
      expect(`${failure(none)}\n${none.notices?.flatMap((n) => n.facts ?? []).join("\n") ?? ""}`).toMatch(/deposit of clp a3/);
    }
  });

  it("is held by name though its amounts are zero, and stops no other", async () => {
    const empty = order(22, "ETH-CLP", "Bid", "2031-05-08T14:00:00.000Z", "0.0", "0.0", ["0.0", "ETH"], { state: "traded" });
    const sale = order(23, "ETH-CLP", "Ask", "2031-05-08T14:00:00.000Z", "0.0", "0.0", ["0.0", "CLP"], { state: "traded" });
    const none = quick(9, "bid", "2031-05-07T16:30:00.000Z", "0.0", "0.0", ["0.0", "CLP"], { quotation_incomplete: true });
    const r = await run(exchange({ lists: { "markets/eth-clp/orders": [empty, sale, ...(LISTS["markets/eth-clp/orders"] ?? [])], reserved_price_orders: [none, ...(LISTS.reserved_price_orders ?? [])] } }), { now: LATER });
    expect(r.events).toHaveLength(10);
    expect(r.sent[0]?.payload).not.toHaveProperty("held");
    expect(r.notices?.flatMap((n) => n.facts ?? []).join()).toMatch(/order 22.*order 23|quick order 9/s);
  });

  it("is to be looked for before a person enters it", async () => {
    const r = await run(exchange({ lists }), { now: LATER });
    const text = r.notices?.find((n) => n.subject === "api-buda")?.text ?? "";
    expect(text).toMatch(/cannot read.*look for it.*only if it is missing/);
  });
});

describe("what the API's history leaves open", () => {
  const receive = { day: "2031-05-12", coin: "eth" as const, units: "0.19" };
  const gaps = { ...NO_GAPS, receives_without_cost: [receive, receive] };

  it("names under its own key only what the files do not state", async () => {
    const files = { exchange: "buda", events: [{ type: "coin_receive", ...receive, units: "0.190" }] } as ExchangeAccountHistoryPayload;
    expect(gapsNotInFiles(gaps, files).receives_without_cost).toEqual([receive]);
    expect((await run(exchange(), { gaps, files })).notices).toMatchObject([{ subject: "api-buda", facts: ["2031-05-12 received 0.19 ETH"] }]);
  });

  it("names a trade a row on file may be, in a dry run too", async () => {
    const r = await run(exchange(), { apply: false, gaps: { ...NO_GAPS, unclear: [{ day: "2031-05-04", type: "trade", asset: "eth", amount: "0.496" }] } });
    expect(r.notices?.[0]?.facts).toEqual(["not written, a row on file may be it: 2031-05-04 traded 0.496 ETH"]);
    expect(r.text).toMatch(/1 of them not written.*\n.*2031-05-04 traded 0\.496 ETH/);
  });
});

it("half a stored key is its owner's to complete", () => {
  expect(() => budaCredentials((_s, account) => (account === "api-secret" ? "s" : null))).toThrow(ClassifiedStepError);
});

describe("the kept readings of fetch:buda", () => {
  const silent = () => exchange({ respond: () => new Error("the site was asked") });
  const at = (day: number) => new Date(`2031-05-${day}T15:00:00Z`);

  it("send what the site's own answers did, with no key and no request, and never as a scheduled read", async () => {
    // A list that grew between two pages, one that is not served, an odd item, and a balance that moved meanwhile.
    let balances = 0;
    const x = exchange({
      balances: () => ({ ...BALANCES, CLP: (balances += 1) === 1 ? "1.0" : BALANCES.CLP }),
      lists: { "currencies/clp/deposits": [transfer("a9", "CLP", "2031-05-16T15:00:00.000Z", "x"), ...(LISTS["currencies/clp/deposits"] ?? [])] },
      respond: (p, n) => (p === "markets/btc-clp/orders" ? new Response("", { status: 404 }) : p === "markets/eth-clp/orders" && n === 4 ? new Response(JSON.stringify({ orders: [], meta: { current_page: 1, total_count: 2, total_pages: 1 } })) : null),
    });
    const live = await run(x, { scheduled: true });
    expect(live.text).toMatch(/CLP: its balance was moving/);
    expect(live.text).toMatch(/list\(s\) not given/);
    const off = silent();
    const stored = await run(off, { scheduled: true, stored: true, now: LATER });
    expect(off.requests).toEqual([]);
    const { unattended, ...payload } = live.sent[0]!.payload;
    expect(unattended).toBe(true);
    expect(stored.sent).toEqual([{ payload, dry: false }]);
    expect(stored.text).toContain("as read 2031-05-20T15:00");
    expect(stored.text).toMatch(/CLP: its balance was moving/);
  });

  it("hold no key, secret, signature or nonce, though an answer repeats them all, and are their owner's alone", async () => {
    const seen: string[] = [];
    const x = exchange();
    const echo: BudaDeps = {
      ...x.deps,
      fetch: async (url, init) => {
        const sent = [...new Headers(init.headers)].flatMap(([name, value]) => (name.startsWith("x-sbtc") ? [value] : []));
        seen.push(...sent, CREDENTIALS.secret);
        const body = (await (await x.deps.fetch(url, init)).json()) as Item;
        const nonce = Number(new Headers(init.headers).get("X-SBTC-NONCE"));
        return new Response(JSON.stringify({ ...body, debug: { said: `GET ${sent.join(" ")} ${CREDENTIALS.secret}`, nonce, [sent.join(" ")]: 1 } }));
      },
    };
    const r = await run({ ...x, deps: echo });
    expect([r.exitCode, r.events.length]).toEqual([0, 10]);
    const [name] = kept();
    const file = path.join(readingsDir(), name!);
    const text = fs.readFileSync(file, "utf8");
    expect(new Set(seen).size).toBeGreaterThan(20);
    for (const secret of seen) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/sbtc|authorization|buda\.com/i);
    expect([readingsDir(), file].map((p) => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o600]);
  });

  it("are the last two, also while the server has the run wait, and stay as they are after a refusal or a report", async () => {
    await run(exchange(), { now: at(20) });
    await run(exchange(), { now: at(21), refused: true });
    await run(exchange(), { now: at(22), apply: false });
    expect(kept()).toHaveLength(3);
    await run(exchange(), { now: at(23), refused: true });
    expect(kept()).toHaveLength(4);
    await run(exchange(), { now: at(24), details: { waiting_for_first_apply: true } });
    expect(kept().map((n) => n.slice(0, 18))).toEqual(["account-2031-05-23", "account-2031-05-24"]);
    await run(silent(), { stored: true });
    expect(kept()).toHaveLength(2);
  });

  it("go back to the last whole one, past a read cut short and one whose list never held together", async () => {
    expect((await run(silent(), { stored: true })).result).toEqual({ nothing_to_do: "no reading of Buda's account is kept" });
    await run(exchange(), { now: at(20) });
    await run(exchange({ respond: (_p, n) => (n > 5 ? new Response("", { status: 500 }) : null) }), { now: at(21) });
    await run(exchange({ respond: (p) => (p === "reserved_price_orders" ? new Response(JSON.stringify({ reserved_price_orders: [], meta: { current_page: 1, total_count: 2, total_pages: 1 } })) : null) }), { now: at(22) });
    expect(kept()).toHaveLength(3);
    const r = await run(silent(), { stored: true });
    expect(r.events).toHaveLength(10);
    expect(r.text).toContain("as read 2031-05-20T15:00");
  });

  it("keep the last one with a list Buda stopped giving, send the list from it, and drop it once the list is back", async () => {
    const withoutDeposits = () => exchange({ respond: (p) => (p === "currencies/clp/deposits" ? new Response("", { status: 403 }) : null) });
    const first = await run(exchange(), { now: at(20) });
    for (const day of [21, 22, 23]) await run(withoutDeposits(), { now: at(day) });
    expect(kept().map((n) => n.slice(8, 18))).toEqual(["2031-05-20", "2031-05-22", "2031-05-23"]);
    const r = await run(silent(), { stored: true });
    expect(r.events).toEqual(first.events);
    expect(r.text).toContain("as read 2031-05-23T15:00");
    expect(r.text).toMatch(/currencies\/clp\/deposits.*as read 2031-05-20T15:00/);
    // A normal run says what the site gave it, and no more.
    expect((await run(withoutDeposits(), { now: at(24) })).events.length).toBeLessThan(first.events.length);
    await run(exchange(), { now: at(25) });
    expect(kept().map((n) => n.slice(8, 18))).toEqual(["2031-05-24", "2031-05-25"]);
  });

  it("go past an empty file, and stop at one of another shape instead of sending an older one unsaid", async () => {
    await run(exchange(), { now: at(20) });
    fs.writeFileSync(path.join(readingsDir(), "account-2031-05-21T15-00-00-000Z.jsonl"), "");
    expect((await run(silent(), { stored: true })).text).toContain("as read 2031-05-20T15:00");
    // The bare body, without the status it came with.
    RawReading.live(BUDA_READING, at(22)).store("balances", {}, { balances: [] });
    const r = await run(silent(), { stored: true });
    expect(r).toMatchObject({ exitCode: 1, sent: [] });
  });

  it("fail the read when an answer cannot be kept, asking no more", async () => {
    fs.writeFileSync(readingsDir(), "a file where the folder goes");
    const x = exchange();
    const r = await run(x);
    expect(r).toMatchObject({ exitCode: 1, sent: [] });
    expect(failure(r)).toMatch(/could not be written/);
    expect(x.requests).toHaveLength(1);
  });
});
