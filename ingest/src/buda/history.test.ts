import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exchangeAccountHistoryKind, type ExchangeAccountHistoryApplyDetails, type ExchangeAccountHistoryPayload, type IngestResult } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import { budaHistoryPayload, readHistoryCsv, readTradeDetails } from "./history.js";
import { BUDA_HISTORY_FILE, gapNotices, importBudaHistory } from "./importHistory.js";

const HEADER = "date,kind,status,coin,coin_amount,clp";
const CSV = [
  HEADER,
  "2031-05-14,retiro_clp,Transferido,,,50000",
  "2031-05-12,coin_in,Abonado,ETH,0.19,",
  "2031-05-09,coin_out,Transferido,ETH,0.2,",
  "2031-05-08,coin_swap,Confirmada,ETH,0.1,",
  "2031-05-05,sell,Ejecutada,ETH,0.1,59520",
  "2031-05-04,buy,Ejecutada,BTC,0.02,100800",
  "2031-05-04,buy,Confirmada,ETH,0.5,300000",
  "2031-05-02,abono_clp,Abonado,,,456789",
  "2031-05-01,abono_clp,Rechazado,,,999",
];
const ROWS = [
  "Compra mercado ETH/BTC|0,1 ETH||0,0008 ETH|0,1|5/8/2031, 9:00:01 AM|swap1",
  "Venta limit ETH/CLP|0,1 ETH|$59.520|$480|$600.000|5/5/2031, 12:10:00 AM|sell1",
  "Compra BTC|0,02 BTC|$100.800|$800|$5.000.000|5/4/2031, 12:30:00 PM|btc1",
  "Compra mercado ETH/CLP|0,5 ETH|$300.000|0,004 ETH|$600.000|5/4/2031, 1:05:09 AM|eth1",
];
const details = (rows: string[] = ROWS) => JSON.stringify({ source: "synthetic", columns: ["type", "amount", "clp", "fee", "price", "created_at", "id"], rows });
const payload = (csv: string[] = CSV, rows: string[] = ROWS) => budaHistoryPayload(readHistoryCsv(csv.join("\n")).rows, readTradeDetails([{ name: "details.json", text: details(rows) }]));
const swapLine = (from: string, to: string) => CSV.map((l) => (l === from ? to : l));

describe("Buda history", () => {
  it("states each executed event in the order of its day, with what moved exactly", () => {
    const p = payload();
    expect(exchangeAccountHistoryKind.payload.parse(p)).toEqual(p);
    expect(p.events.map((e) => (e.type === "trade" ? `${e.trade_id} ${e.at}` : `${e.type} ${e.day}`))).toEqual([
      "cash_deposit 2031-05-02",
      "eth1 2031-05-04 01:05:09",
      "btc1 2031-05-04 12:30:00",
      "sell1 2031-05-05 00:10:00",
      "swap1 2031-05-08 09:00:01",
      "coin_send 2031-05-09",
      "coin_receive 2031-05-12",
      "cash_withdrawal 2031-05-14",
    ]);
    const legs = p.events.flatMap((e) => (e.type === "trade" ? [[e.trade_id, e.paid, e.received]] : []));
    expect(legs).toEqual([
      ["eth1", { asset: "clp", amount: "300000" }, { asset: "eth", amount: "0.496" }],
      ["btc1", { asset: "clp", amount: "100800" }, { asset: "btc", amount: "0.02" }],
      ["sell1", { asset: "eth", amount: "0.1" }, { asset: "clp", amount: "59520" }],
      ["swap1", { asset: "btc", amount: "0.01" }, { asset: "eth", amount: "0.0992" }],
    ]);
    expect(p.events).toContainEqual({ type: "coin_send", day: "2031-05-09", coin: "eth", units: "0.2", network_fee: null });
  });

  it("counts a rejected event and leaves it out", () => {
    expect(readHistoryCsv(CSV.join("\n"))).toMatchObject({ rejected: 1, rows: { length: 8 } });
  });

  it.each([
    ["an unknown kind", swapLine(CSV[2]!, "2031-05-12,staking,Abonado,ETH,0.19,"), ROWS, /unknown kind «staking»/],
    ["an unknown status", swapLine(CSV[2]!, "2031-05-12,coin_in,Pendiente,ETH,0.19,"), ROWS, /unknown status «Pendiente»/],
    ["an unknown coin", swapLine(CSV[2]!, "2031-05-12,coin_in,Abonado,DOGE,0.19,"), ROWS, /does not know the coin «DOGE»/],
    ["another header", [HEADER.replace("clp", "usd"), ...CSV.slice(1)], ROWS, /columns/],
    ["a trade without its detail", CSV, ROWS.slice(1), /line 5: no trade detail/],
    ["a detail of no trade", CSV, [...ROWS, ROWS[3]!.replace("eth1", "eth2")], /of no trade of the history: eth2/],
    ["a detail of another day", CSV, ROWS.map((r) => r.replace("5/8/2031", "5/9/2031")), /no trade detail/],
    ["pesos that disagree", CSV, ROWS.map((r) => r.replace("$300.000", "$300.001")), /says 300000 pesos and its panel 300001/],
    ["a price that does not make the pesos", CSV, ROWS.map((r) => r.replace("$5.000.000", "$5.100.000")), /make 102800/],
    ["an unknown type of trade", CSV, ROWS.map((r) => r.replace("Compra BTC", "Canje BTC")), /unknown type «Canje BTC»/],
  ])("refuses %s", (_what, csv, rows, message) => {
    expect(() => payload(csv, rows)).toThrow(message);
  });

  it("gives each of two equal orders of one day the panel of its own pesos, whatever the list's order", () => {
    const rows = [...ROWS, "Compra mercado ETH/CLP|0,5 ETH|$310.000|0,004 ETH|$620.000|5/4/2031, 6:00:00 PM|eth2"];
    const line = CSV[7]!.replace("300000", "310000");
    const pesosOf = (csv: string[]) => Object.fromEntries(payload(csv, rows).events.flatMap((e) => (e.type === "trade" && e.trade_id.startsWith("eth") ? [[e.trade_id, e.paid.amount]] : [])));
    expect(pesosOf([...CSV.slice(0, 7), line, ...CSV.slice(7)])).toEqual({ eth1: "300000", eth2: "310000" });
    expect(pesosOf([...CSV.slice(0, 8), line, ...CSV.slice(8)])).toEqual({ eth1: "300000", eth2: "310000" });
  });

  it("adds the files of details up, and refuses two readings of one trade", () => {
    const read = (second: string) => readTradeDetails([{ name: "a.json", text: details() }, { name: "b.json", text: details([second]) }]);
    expect(read(ROWS[0]!)).toHaveLength(4);
    expect(() => read(ROWS[0]!.replace("0,0008", "0,0009"))).toThrow(/trade swap1 reads/);
  });
});

describe("import:buda-history", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "buda-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const answer = (d: Partial<ExchangeAccountHistoryApplyDetails>) =>
    ({ details: { accounts_created: [], written: {}, on_file: 0, new_events: [], fees_added: [], differing: [], gaps: { sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] }, ...d } }) as unknown as IngestResult;
  const run = (send: (p: ExchangeAccountHistoryPayload, dry: boolean) => Promise<IngestResult>, apply = true) => importBudaHistory({ apply, dir, send, print: () => {} });
  const never = () => Promise.reject(new Error("sent"));

  it("passes with nothing to do without files, and fails with details alone", async () => {
    expect(await run(never)).toMatchObject({ exitCode: 0, result: { nothing_to_do: "no Buda history on file" }, notices: null });
    fs.writeFileSync(path.join(dir, "buda-trade-details-2031-06-01.json"), details());
    expect(await run(never)).toMatchObject({ exitCode: 1, notices: null });
  });

  it("sends the whole history, counts what was written and says what it leaves open", async () => {
    fs.writeFileSync(path.join(dir, BUDA_HISTORY_FILE), CSV.join("\n"));
    const sent: [number, boolean][] = [];
    const gaps = { sends_without_fee: [{ day: "2031-05-09", coin: "eth" as const, units: "0.2" }], receives_without_cost: [], unclear: [], fees_unsettled: [] };
    const out = await run(async (p, dry) => {
      sent.push([p.events.length, dry]);
      return answer({ written: { Ether: { buy: 1, sell: 1 } }, gaps });
    });
    expect(sent).toEqual([[8, false]]);
    expect(out).toMatchObject({ exitCode: 0, result: { inserted: 2 } });
    expect(out.notices).toHaveLength(1);
    expect(gapNotices({ sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] })).toEqual([]);
  });

  it("names a move that was not written, and counts two equal ones of a day", () => {
    const send = { day: "2031-05-09", coin: "eth" as const, units: "0.2" };
    const [notice] = gapNotices({ sends_without_fee: [send, send], receives_without_cost: [], unclear: [{ day: "2031-05-12", type: "cash_deposit", asset: "clp", amount: "1000" }], fees_unsettled: [] });
    expect(notice?.text).toContain("leaves 3 move(s) open");
    expect(notice?.facts).toEqual(["2031-05-09 sent 0.2 ETH (2 times)", "not written, a row on file may be it: 2031-05-12 deposited 1000 CLP"]);
  });

  it("sends nothing when a file does not read whole", async () => {
    fs.writeFileSync(path.join(dir, BUDA_HISTORY_FILE), CSV.slice(0, 5).join("\n"));
    const out = await run(never);
    expect(out.exitCode).toBe(1);
    expect(out.result.problems?.[0]).toMatch(/of no trade of the history/);
  });
});
