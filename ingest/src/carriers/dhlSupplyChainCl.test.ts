import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { dhlSupplyChainClUrl, parseDhlSupplyChainClAnswer, readDhlSupplyChainCl } from "./dhlSupplyChainCl.js";

/** A synthetic answer in the endpoint's shape (no real order, person or address). */
const answer = () => JSON.parse(fs.readFileSync(new URL("./testdata/dhlSupplyChainClInTransit.json", import.meta.url), "utf8")) as { orders: Record<string, unknown>[] };

describe("DHL Supply Chain Chile reader", () => {
  it("keeps the status, its code and the arrival as the local day, and nothing else", () => {
    const read = parseDhlSupplyChainClAnswer("SYNTH0000001", answer());
    // 2096-12-02T02:59Z at -03:00 is the evening of 1 December.
    expect(read).toEqual({ status: "in_transit", status_code: "IN_TRANSIT", stage: "in_transit", last_event: { at: "2096-11-30T18:20:48.000Z", place: null }, eta: { from: "2096-12-01", to: "2096-12-01" }, delivered_on: null });
    expect(JSON.stringify(read)).not.toMatch(/Synthetic|123456|SYNTH-ORDER/);
  });

  it("reads a delivered order's day and an answer with no arrival", () => {
    const a = answer();
    a.orders[0] = { ...a.orders[0], status_code: "DELIVERED", order_status_date: "2096-12-02T01:30:00.000Z", order_status_date_tz: "-03:00", estimated_time_of_arrival: null };
    expect(parseDhlSupplyChainClAnswer("SYNTH0000001", a)).toEqual({ status: "delivered", status_code: "DELIVERED", stage: "delivered", last_event: { at: "2096-12-02T01:30:00.000Z", place: null }, eta: null, delivered_on: "2096-12-01" });
  });

  it("reads a failed delivery attempt as still in transit, keeping its code", () => {
    const a = answer();
    a.orders[0] = { ...a.orders[0], status_code: "DELIVERY_FAILED" };
    expect(parseDhlSupplyChainClAnswer("SYNTH0000001", a)).toEqual({
      status: "in_transit",
      status_code: "DELIVERY_FAILED",
      stage: "delivery_failed",
      last_event: { at: "2096-11-30T18:20:48.000Z", place: null },
      eta: { from: "2096-12-01", to: "2096-12-01" },
      delivered_on: null,
    });
  });

  it("reads a status code it does not map as unknown, keeping its code and arrival", () => {
    const a = answer();
    a.orders[0] = { ...a.orders[0], status_code: "OUT_FOR_DELIVERY" };
    expect(parseDhlSupplyChainClAnswer("SYNTH0000001", a)).toEqual({
      status: "unknown",
      status_code: "OUT_FOR_DELIVERY",
      stage: null,
      last_event: { at: "2096-11-30T18:20:48.000Z", place: null },
      eta: { from: "2096-12-01", to: "2096-12-01" },
      delivered_on: null,
    });
  });

  it("throws on no order, several orders or another shape", () => {
    expect(() => parseDhlSupplyChainClAnswer("SYNTH0000001", { orders: [] })).toThrow(/no order found/);
    expect(() => parseDhlSupplyChainClAnswer("SYNTH0000001", { orders: [answer().orders[0], answer().orders[0]] })).toThrow(/2 orders/);
    expect(() => parseDhlSupplyChainClAnswer("SYNTH0000001", { results: [] })).toThrow(/without an orders list/);
    const noOffset = answer();
    noOffset.orders[0] = { ...noOffset.orders[0], estimated_time_of_arrival_tz: "" };
    expect(() => parseDhlSupplyChainClAnswer("SYNTH0000001", noOffset)).toThrow(/offset/);
    const noStatusOffset = answer();
    noStatusOffset.orders[0] = { ...noStatusOffset.orders[0], order_status_date_tz: null };
    expect(() => parseDhlSupplyChainClAnswer("SYNTH0000001", noStatusOffset)).toThrow(/order_status_date has no/);
  });

  it("asks the public endpoint with the number only, and refuses an answer that is not JSON", async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(answer()), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }));
    const read = await readDhlSupplyChainCl("SYNTH0000001", fetchFn as unknown as typeof fetch);
    expect(read.status).toBe("in_transit");
    expect(String(fetchFn.mock.calls[0]![0])).toBe(dhlSupplyChainClUrl("SYNTH0000001"));
    expect(dhlSupplyChainClUrl("SYNTH0000001")).toMatch(/^https:\/\/mysctrackandtrace\.dhl\.com\/cv\/orders\/v2\/pub\?country=CL&lang=ES&query=SYNTH0000001&/);
    const html = vi.fn(async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(readDhlSupplyChainCl("SYNTH0000001", html as unknown as typeof fetch)).rejects.toThrow(/not JSON/);
    const down = vi.fn(async () => new Response("", { status: 503 }));
    await expect(readDhlSupplyChainCl("SYNTH0000001", down as unknown as typeof fetch)).rejects.toThrow(/HTTP 503/);
  });
});
