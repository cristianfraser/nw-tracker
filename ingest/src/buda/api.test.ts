import { exchangeAccountHistoryKind, type ExchangeAccountHistoryApplyDetails, type ExchangeAccountHistoryPayload, type ExchangeEvent, type IngestResult } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ClassifiedStepError } from "../stepFailure.js";
import { BUDA_API_ORIGIN, budaReader, budaSignature, type BudaDeps } from "./apiClient.js";
import { budaCredentials, gapsNotInFiles, importBudaApi } from "./apiImport.js";
import { readFees, splitFee, type FeeVerdict } from "./feeReadings.js";
import { budaHistoryPayload, readHistoryCsv, readTradeDetails } from "./history.js";

const VECTOR = "55f079350ee68ec0c3e6ab1e1756378db54f0cef10b2cbce390845e632027c00c5214861fac6d5f6fead297748e0cf72";
const CREDENTIALS = { key: "synthetic-key", secret: "synthetic-secret" };
const NOW = 1_900_000_000_000;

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
  reserved_price_orders: [quick(5, "bid", "2031-05-04T16:30:00.000Z", "0.02", "100000.0", ["800.0", "CLP"]), quick(4, "bid", "2031-05-04T16:20:00.000Z", "0.02", "100000.0", ["800.0", "CLP"], { state: "rejected", trade_order_id: null })],
  "currencies/clp/deposits": [transfer("a1", "CLP", "2031-05-02T15:00:00.000Z", "456789.0"), transfer("a0", "CLP", "2031-05-01T15:00:00.000Z", "999.0", { state: "rejected" })],
  "currencies/clp/withdrawals": [transfer(1, "CLP", "2031-05-15T03:59:59.000Z", "50000.0")],
  "currencies/btc/deposits": [],
  "currencies/btc/withdrawals": [],
  "currencies/eth/deposits": [transfer("e1", "ETH", "2031-05-12T15:00:00.000Z", "0.19")],
  "currencies/eth/withdrawals": [transfer(2, "ETH", "2031-05-09T15:00:00.000Z", "0.2", { fee: ["0.002", "ETH"] })],
};
const BALANCES = { CLP: "65509.0", BTC: "0.01", ETH: "0.4832" };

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

const NO_GAPS: ExchangeAccountHistoryApplyDetails["gaps"] = { sends_without_fee: [], receives_without_cost: [], unclear: [] };
const answer = (gaps = NO_GAPS) => ({ details: { accounts_created: [], written: {}, on_file: 0, differing: [], gaps } }) as unknown as IngestResult;

async function run(x: ReturnType<typeof exchange>, o: { apply?: boolean; gaps?: typeof NO_GAPS; files?: ExchangeAccountHistoryPayload } = {}) {
  const sent: { payload: ExchangeAccountHistoryPayload; dry: boolean }[] = [];
  const lines: string[] = [];
  const out = await importBudaApi({
    apply: o.apply ?? true, credentials: () => CREDENTIALS, deps: x.deps, files: () => o.files ?? null, print: (l) => lines.push(l),
    send: async (payload, dry) => { sent.push({ payload: exchangeAccountHistoryKind.payload.parse(payload) as ExchangeAccountHistoryPayload, dry }); return answer(o.gaps); },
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
    expect(Object.keys(budaReader(CREDENTIALS, x.deps)).sort()).toEqual(["all", "one"]);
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
  it("reads every page, and again when the list grew under it", async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }));
    const many = exchange({ lists: { "markets/btc-clp/orders": ids(650) } });
    expect(await budaReader(CREDENTIALS, many.deps).all("markets/btc-clp/orders", "orders", item)).toHaveLength(650);
    expect(many.requests.map((r) => new URL(r.url).search)).toEqual(["?page=1&per=300", "?page=2&per=300", "?page=3&per=300"]);
    const page = (from: number, to: number, total: number, n: number) => new Response(JSON.stringify({ orders: ids(to).slice(from), meta: { current_page: n, total_count: total, total_pages: 2 } }));
    const grown = exchange({ lists: { "markets/btc-clp/orders": ids(301) }, respond: (_p, n) => (n === 1 ? page(0, 300, 300, 1) : n === 2 ? page(299, 301, 301, 2) : null) });
    expect(await budaReader(CREDENTIALS, grown.deps).all("markets/btc-clp/orders", "orders", item)).toHaveLength(301);
    const never = exchange({ respond: (_p, n) => page(0, 2, n, 1) });
    await expect(budaReader(CREDENTIALS, never.deps).all("markets/btc-clp/orders", "orders", item)).rejects.toThrow(/answers as page|do not add up/);
  });

  it("tries again what passes by itself, a full minute after too many requests, and gives up as transient", async () => {
    const x = exchange({ respond: (_p, n) => (n === 1 ? new TypeError("fetch failed") : n === 2 ? new Response("", { status: 503 }) : n === 3 ? new Response("", { status: 429 }) : null) });
    await budaReader(CREDENTIALS, x.deps).all("markets/btc-clp/orders", "orders", item);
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
    const csv = ["date,kind,status,coin,coin_amount,clp", "2031-05-14,retiro_clp,Transferido,,,50000", "2031-05-12,coin_in,Abonado,ETH,0.19,", "2031-05-09,coin_out,Transferido,ETH,0.2,", "2031-05-08,coin_swap,Confirmada,ETH,0.1,", "2031-05-05,sell,Ejecutada,ETH,0.1,59520", "2031-05-04,buy,Ejecutada,BTC,0.02,100800", "2031-05-04,buy,Confirmada,ETH,0.5,300000", "2031-05-02,abono_clp,Abonado,,,456789"].join("\n");
    const rows = ["Compra mercado ETH/BTC|0,1 ETH||0,0008 ETH|0,1|5/8/2031, 9:00:01 AM|order-13", "Venta limit ETH/CLP|0,1 ETH|$59.520|$480|$600.000|5/5/2031, 12:10:00 AM|order-12", "Compra BTC|0,02 BTC|$100.800|$800|$5.000.000|5/4/2031, 12:30:00 PM|quick-5", "Compra mercado ETH/CLP|0,5 ETH|$300.000|0,004 ETH|$600.000|5/4/2031, 1:05:09 AM|order-11"];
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
    expect(r.text).toMatch(/8 settled event\(s\)/);
    expect(r.text).toMatch(/nothing written/);
    expect(r.result.inserted).toBe(0);
  });

  it("leaves a pending event out until it settles", async () => {
    const pending = transfer("a2", "CLP", "2031-05-20T15:00:00.000Z", "1000.0", { state: "pending_confirmation" });
    const deposits = LISTS["currencies/clp/deposits"] ?? [];
    const before = await run(exchange({ lists: { "currencies/clp/deposits": [pending, ...deposits] } }));
    expect(before.exitCode).toBe(0);
    expect(before.events).toHaveLength(8);
    expect(before.text).toMatch(/1 not settled yet.*deposit of clp a2/);
    const after = await run(exchange({ lists: { "currencies/clp/deposits": [{ ...pending, state: "confirmed" }, ...deposits] }, balances: { ...BALANCES, CLP: "66509.0" } }));
    expect(after.events).toHaveLength(9);
    // An order filled in part moved the balance already, and is an event once it ends.
    const resting = order(14, "ETH-CLP", "Bid", "2031-05-16T13:00:00.000Z", "0.1", "60000.0", ["0.0008", "ETH"], { state: "pending" });
    const partly = await run(exchange({ lists: { "markets/eth-clp/orders": [resting, ...(LISTS["markets/eth-clp/orders"] ?? [])] }, balances: { ...BALANCES, CLP: "5509.0", ETH: "0.5824" } }));
    expect(partly).toMatchObject({ exitCode: 0 });
    expect(partly.events).toHaveLength(8);
  });

  it("takes a quick order and the market order it names as one trade", async () => {
    const same = order(9_005, "BTC-CLP", "Bid", "2031-05-04T16:30:01.000Z", "0.02", "100000.0", ["0.0", "BTC"]);
    expect((await run(exchange({ lists: { "markets/btc-clp/orders": [same] } }))).events).toHaveLength(8);
    const other = { ...same, type: "Ask" };
    expect(failure(await run(exchange({ lists: { "markets/btc-clp/orders": [other] } })))).toMatch(/another trade/);
  });

  it("does nothing without a key, and fails with half of one", async () => {
    const none = await importBudaApi({ apply: true, credentials: () => budaCredentials(() => null), send: () => Promise.reject(new Error("sent")), print: () => {} });
    expect(none).toEqual({ exitCode: 0, result: { nothing_to_do: "no Buda API key stored" }, notices: null });
    const half = await importBudaApi({ apply: true, credentials: () => budaCredentials((_s, account) => (account === "api-key" ? "k" : null)), print: () => {} });
    expect(half).toMatchObject({ exitCode: 1, notices: null, result: { failure_class: { class: "needs_owner", kind: "not_set_up" } } });
  });

  it.each([401, 403])("stops at the first answer that refuses the key (HTTP %i), as its owner's to fix", async (status) => {
    const x = exchange({ respond: () => new Response(JSON.stringify({ message: CREDENTIALS.key }), { status }) });
    const r = await run(x);
    expect(x.requests).toHaveLength(1);
    expect(r).toMatchObject({ exitCode: 1, sent: [], notices: null, result: { failure_class: { class: "needs_owner", kind: "credentials_rejected" } } });
    expect(failure(r)).toMatch(/read-only key.*npm run setup/);
  });

  it.each<[string, Parameters<typeof exchange>[0], RegExp]>([
    ["an unknown state", { lists: { "currencies/clp/deposits": [transfer("a1", "CLP", "2031-05-02T15:00:00.000Z", "456789.0", { state: "reviewing" })] } }, /not what its documentation says \(deposits\.0\.state/],
    ["an amount that is no text", { lists: { "currencies/clp/deposits": [transfer("a1", "CLP", "2031-05-02T15:00:00.000Z", "1", { amount: [456789, "CLP"] })] } }, /deposits\.0\.amount/],
    ["an answer that is not JSON", { respond: () => new Response("<html>12345</html>") }, /not JSON/],
    ["a redirect", { respond: () => new Response(null, { status: 302 }) }, /HTTP 302/],
    ["a traded order that traded nothing", { lists: { "markets/eth-btc/orders": [order(13, "ETH-BTC", "Bid", "2031-05-08T13:00:01.000Z", "0.0", "0.0", ["0.0", "ETH"])] } }, /order 13.*no coins traded/],
    ["a coin the app does not know", { balances: { ...BALANCES, DOGE: "5.0" }, lists: { "currencies/doge/deposits": [transfer("d1", "DOGE", "2031-05-02T15:00:00.000Z", "5.0")], "currencies/doge/withdrawals": [] } }, /does not know the coin «doge»/],
    ["a deposit with a fee", { lists: { "currencies/eth/deposits": [transfer("e1", "ETH", "2031-05-12T15:00:00.000Z", "0.19", { fee: ["0.01", "ETH"] })] } }, /no place for one/],
    ["a fee in another currency", { lists: { "currencies/eth/withdrawals": [transfer(2, "ETH", "2031-05-09T15:00:00.000Z", "0.2", { fee: ["0.002", "BTC"] })] } }, /an amount in btc, not in eth/],
  ])("sends nothing at %s, and repeats no amount", async (_what, o, message) => {
    const r = await run(exchange(o));
    expect(r).toMatchObject({ exitCode: 1, sent: [], notices: null });
    expect(failure(r)).toMatch(message);
    expect(r.text).not.toMatch(/456789|12345/);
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

describe("how a fee reads", () => {
  const send = (balance: string, more: Parameters<typeof exchange>[0] = {}) => run(exchange({ ...more, balances: { ...BALANCES, ETH: balance } }));
  const sent = (events: ExchangeEvent[]) => events.find((e) => e.type === "coin_send");

  it("follows the balance: on top of the amount, or inside it", async () => {
    expect(sent((await send("0.4832")).events)).toMatchObject({ units: "0.2", network_fee: "0.002" });
    expect(sent((await send("0.4852")).events)).toMatchObject({ units: "0.198", network_fee: "0.002" });
  });

  it("sends the rest and fails, naming the event, when no reading makes the balance", async () => {
    const r = await send("0.5");
    expect(r.exitCode).toBe(1);
    // The withdrawal, and the two orders with their commission in the same coin.
    expect(r.events).toHaveLength(5);
    expect(sent(r.events)).toBeUndefined();
    expect(failure(r)).toMatch(/3 Buda event\(s\) not sent.*withdrawal of eth 2/);
    expect(failure(r)).toMatch(/does not make the balance of ETH/);
    expect(r.text).toMatch(/ETH: the history and the balance differ by/);
  });

  it("fails when a currency with no open question does not close, and holds the orders whose commission is in it", async () => {
    const r = await run(exchange({ lists: { reserved_price_orders: [] }, balances: { CLP: "165829.0", BTC: "0", ETH: "0.4832" } }));
    // The commission of 480 read as inside the total would be 480 more; the bitcoin of the swap came from nowhere.
    expect(r.exitCode).toBe(1);
    expect(failure(r)).toMatch(/balance of BTC, CLP/);
    expect(failure(r)).toMatch(/1 Buda event\(s\) not sent.*Buda order 12/);
    expect(r.events.some((e) => e.type === "trade" && e.trade_id === "order-12")).toBe(false);
  });

  it("waits, without failing, while the balance moves", async () => {
    let n = 0;
    const r = await run(exchange({ balances: () => ({ ...BALANCES, ETH: n++ === 0 ? "0.4" : "0.39" }) }));
    expect(r.exitCode).toBe(0);
    expect(sent(r.events)).toBeUndefined();
    expect(r.text).toMatch(/waits for the balance to stand still/);
    const leaving = transfer(3, "ETH", "2031-05-20T15:00:00.000Z", "0.1", { fee: ["0.002", "ETH"], state: "pending_confirmation" });
    const w = await run(exchange({ lists: { "currencies/eth/withdrawals": [leaving, ...(LISTS["currencies/eth/withdrawals"] ?? [])] } }));
    expect(w.exitCode).toBe(0);
    expect(sent(w.events)).toBeUndefined();
  });

  it("reads a quick order by the balances too", async () => {
    const buyOf = (r: { events: ExchangeEvent[] }) => r.events.find((e) => e.type === "trade" && e.trade_id === "quick-5");
    expect(buyOf(await run(exchange({ balances: { ...BALANCES, CLP: "66309.0" } })))).toMatchObject({ paid: { amount: "100000" }, price: "4960000" });
    const sale = quick(6, "ask", "2031-05-10T16:00:00.000Z", "0.005", "25000.0", ["0.0001", "BTC"]);
    const lists = { reserved_price_orders: [sale, ...(LISTS.reserved_price_orders ?? [])] };
    const sold = async (btc: string) => (await run(exchange({ lists, balances: { ...BALANCES, CLP: "90509.0", BTC: btc } }))).events.find((e) => e.type === "trade" && e.trade_id === "quick-6");
    expect(await sold("0.0049")).toMatchObject({ units: "0.0051", paid: { amount: "0.0051" }, received: { amount: "25000" }, price: "5000000" });
    expect(await sold("0.005")).toMatchObject({ units: "0.005", paid: { amount: "0.005" }, price: "5102041" });
  });

  it("takes an answer from one coin to another whose history does not add up, and refuses two answers", () => {
    const move = (currency: string): Parameters<typeof readFees>[0][number][] => [
      { currency, side: "in", amount: "1" },
      { currency, side: "out", amount: "0.5", fee: { question: "withdrawal", amount: "0.01" } },
    ];
    const verdict = (btc: string, eth: string, confirmed?: FeeVerdict["readings"]) => readFees([...move("btc"), ...move("eth")], new Map([["btc", btc], ["eth", eth]]), new Set(), confirmed).readings;
    expect(verdict("0.49", "0.3", {})).toEqual({ withdrawal: "on_top" });
    expect(() => verdict("0.49", "0.5", {})).toThrow(/on top in one currency/);
    expect(verdict("0.3", "0.3", {})).toEqual({});
    expect(verdict("0.3", "0.3", { withdrawal: "included" })).toEqual({ withdrawal: "included" });
    expect(() => splitFee("0.1", "0.1", "included")).toThrow(/as large/);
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
