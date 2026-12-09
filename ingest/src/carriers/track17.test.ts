import { describe, expect, it } from "vitest";
import { CarrierUnidentifiedError } from "./carrierRead.js";
import { parseTrack17TrackInfo, readTrack17 } from "./track17.js";

/** 17TRACK answers as the v2.2 docs describe them; synthetic numbers, no real shipment. */
const NUMBER = "SYNTH17T0001";

const envelope = (accepted: unknown[], rejected: unknown[] = []) => ({ code: 0, data: { accepted, rejected } });
const rejection = (code: number) => ({ number: NUMBER, error: { code, message: `error ${code}` } });

function trackInfo(o: { status: string; sub_status?: string; estimate?: unknown; events?: unknown[]; milestone?: unknown[] }) {
  return {
    number: NUMBER,
    carrier: 100001,
    track_info: {
      shipping_info: { recipient_address: { city: "Somewhere", street: "dropped by the reader" } },
      latest_status: { status: o.status, sub_status: o.sub_status ?? `${o.status}_Other`, sub_status_descr: null },
      latest_event: null,
      time_metrics: { days_after_order: 3, estimated_delivery_date: o.estimate ?? { source: null, from: null, to: null } },
      milestone: o.milestone ?? [],
      tracking: { providers: [{ provider: { key: 100001, name: "Synthetic Express" }, events: o.events ?? [] }] },
    },
  };
}

/** A fetch that answers each endpoint from a queue and records the calls. */
function fakeFetch(answers: Record<string, unknown[]>) {
  const calls: { endpoint: string; body: unknown; token: string | null }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const endpoint = String(url).split("/").pop()!;
    calls.push({ endpoint, body: JSON.parse(String(init.body)), token: new Headers(init.headers).get("17token") });
    const next = answers[endpoint]?.shift();
    if (next === undefined) throw new Error(`unexpected call to ${endpoint}`);
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("17TRACK reader", () => {
  it("reads a registered number without registering it, keeping only the carrier's own estimate", async () => {
    const { fn, calls } = fakeFetch({
      gettrackinfo: [envelope([trackInfo({ status: "InTransit", sub_status: "InTransit_CustomsProcessing", estimate: { source: "Official", from: "2096-12-15T00:00:00-03:00", to: "2096-12-16T23:59:00-03:00" } })])],
    });
    const read = await readTrack17(NUMBER, { fetchFn: fn, key: "synthetic-key" });
    expect(read).toMatchObject({ status: "in_transit", status_code: "InTransit_CustomsProcessing", eta: { from: "2096-12-15", to: "2096-12-16" }, delivered_on: null });
    expect(calls).toEqual([{ endpoint: "gettrackinfo", body: [{ number: NUMBER }], token: "synthetic-key" }]);
  });

  it("registers an unknown number with nothing but the number, then reads it", async () => {
    const { fn, calls } = fakeFetch({
      gettrackinfo: [envelope([], [rejection(-18019902)]), envelope([trackInfo({ status: "NotFound" })])],
      register: [envelope([{ number: NUMBER, carrier: 100001, origin: 1 }])],
    });
    const read = await readTrack17(NUMBER, { fetchFn: fn, key: "k" });
    expect(calls.map((c) => c.endpoint)).toEqual(["gettrackinfo", "register", "gettrackinfo"]);
    expect(calls[1]!.body).toEqual([{ number: NUMBER }]);
    // Registered, nothing from the carrier yet: still expected, no date.
    expect(read).toMatchObject({ status: "expected", status_code: "NotFound_Other", eta: null });
    expect(read.notice).toBeUndefined();
  });

  it("registers under the carrier the server maps the printed name to, and reads without it", async () => {
    const { fn, calls } = fakeFetch({
      gettrackinfo: [envelope([], [rejection(-18019902)]), envelope([trackInfo({ status: "InfoReceived" })])],
      register: [envelope([{ number: NUMBER, carrier: 100002, origin: 1 }])],
    });
    await readTrack17(NUMBER, { carrier: 100002, fetchFn: fn, key: "k" });
    expect(calls.map((c) => c.body)).toEqual([[{ number: NUMBER }], [{ number: NUMBER, carrier: 100002 }], [{ number: NUMBER }]]);

    // A mapped carrier 17TRACK still cannot place is a wrong mapping, not a question for the person.
    const wrong = fakeFetch({ gettrackinfo: [envelope([], [rejection(-18019902)])], register: [envelope([], [rejection(-18019903)])] });
    const err = await readTrack17(NUMBER, { carrier: 100002, fetchFn: wrong.fn, key: "k" }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(CarrierUnidentifiedError);
    expect(String(err)).toMatch(/-18019903/);
  });

  it("says so when 17TRACK guessed the carrier, and throws a carrier question when it cannot tell", async () => {
    const guessed = fakeFetch({
      gettrackinfo: [envelope([], [rejection(-18019902)]), envelope([trackInfo({ status: "InfoReceived" })])],
      register: [envelope([{ number: NUMBER, carrier: 100001, origin: 3 }])],
    });
    expect((await readTrack17(NUMBER, { fetchFn: guessed.fn, key: "k" })).notice).toMatch(/guessed the carrier/);

    const unknown = fakeFetch({ gettrackinfo: [envelope([], [rejection(-18019902)])], register: [envelope([], [rejection(-18019903)])] });
    await expect(readTrack17(NUMBER, { fetchFn: unknown.fn, key: "k" })).rejects.toBeInstanceOf(CarrierUnidentifiedError);
  });

  it("reads the delivered day from the carrier's event, never today", () => {
    const delivered = trackInfo({
      status: "Delivered",
      events: [
        { time_iso: "2096-12-17T09:10:00-03:00", sub_status: "OutForDelivery_Other", description: "dropped" },
        { time_iso: "2096-12-17T14:05:00-03:00", sub_status: "Delivered_Other", description: "dropped" },
      ],
    });
    expect(parseTrack17TrackInfo(NUMBER, delivered)).toEqual({ status: "delivered", status_code: "Delivered_Other", eta: null, delivered_on: "2096-12-17" });
    const fromMilestone = trackInfo({ status: "Delivered", milestone: [{ key_stage: "Delivered", time_iso: "2096-12-18T10:00:00-03:00" }] });
    expect(parseTrack17TrackInfo(NUMBER, fromMilestone).delivered_on).toBe("2096-12-18");
    expect(() => parseTrack17TrackInfo(NUMBER, trackInfo({ status: "Delivered" }))).toThrow(/no event states when/);
  });

  it("leaves 17TRACK's modelled estimate out, and maps a status it does not know to unknown", () => {
    const modelled = trackInfo({ status: "InTransit", estimate: { source: "17TRACK", from: "2096-12-15", to: "2096-12-20" } });
    expect(parseTrack17TrackInfo(NUMBER, modelled).eta).toBeNull();
    expect(parseTrack17TrackInfo(NUMBER, trackInfo({ status: "Teleported" })).status).toBe("unknown");
    expect(parseTrack17TrackInfo(NUMBER, trackInfo({ status: "Expired" })).status).toBe("exception");
  });

  it("throws on an answer it does not know or an error code", async () => {
    const bad = fakeFetch({ gettrackinfo: [{ code: 0, data: { items: [] } }] });
    await expect(readTrack17(NUMBER, { fetchFn: bad.fn, key: "k" })).rejects.toThrow(/accepted \/ rejected/);
    const refused = fakeFetch({ gettrackinfo: [envelope([], [rejection(-18019910)])] });
    await expect(readTrack17(NUMBER, { fetchFn: refused.fn, key: "k" })).rejects.toThrow(/-18019910/);
  });
});
