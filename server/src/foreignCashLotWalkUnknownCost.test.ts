import { describe, expect, it } from "vitest";
import { foreignFxTaxGainsForYear, type ForeignFxTaxGainsOptions } from "./f22/foreignFx.js";
import { walkForeignCashLots, type ForeignWalkInput, type ForeignWalkRequest, type ForeignWalkRow } from "./foreignCashLotWalk.js";
import { foreignCashTaxDisposalsFromRows } from "./foreignCashTaxLotEvents.js";
import type { OfficialIpcLookup } from "./siiOfficialIpc.js";
import { ForeignCashCostUnknownError, TaxLotCostUnknownError } from "./taxLots.js";

/**
 * Money of unknown cost in the foreign-cash lot walk: the balance a broker cash account held
 * before its first document (`opening_balance`, `cashOpeningBalances.ts`).
 */
const USD_A = 9301;
const USD_B = 9302;
const EUR = 9303;
const CLP = 9304;
const STOCK = 9305;
const CARD = 9306;
const SCOPE = new Map([[USD_A, "usd"], [USD_B, "usd"], [EUR, "eur"]]);

function row(r: Partial<ForeignWalkRow> & { id: number; occurred_on: string; amount: number; currency: string }): ForeignWalkRow {
  return {
    id: r.id,
    account_id: r.account_id ?? null,
    from_account_id: r.from_account_id ?? null,
    to_account_id: r.to_account_id ?? null,
    amount: r.amount,
    currency: r.currency,
    counter_amount: r.counter_amount ?? null,
    counter_currency: r.counter_currency ?? null,
    occurred_on: r.occurred_on,
    note: null,
    units_delta: r.units_delta ?? null,
    flow_kind: r.flow_kind ?? null,
  };
}
const opening = (id: number, on: string, account: number, usd: number) => row({ id, occurred_on: on, account_id: account, amount: usd, currency: "usd", flow_kind: "opening_balance" });
const buyUsd = (id: number, on: string, to: number, usd: number, clp: number) =>
  row({ id, occurred_on: on, from_account_id: CLP, to_account_id: to, amount: clp, currency: "clp", counter_amount: usd, counter_currency: "usd", flow_kind: "fx_exchange" });
const spend = (id: number, on: string, from: number, to: number, usd: number, flow_kind: string | null) =>
  row({ id, occurred_on: on, from_account_id: from, to_account_id: to, amount: usd, currency: "usd", flow_kind, units_delta: flow_kind === "stock_buy" ? 1 : null });

/** The cost tracer's shape: an opening of unknown cost, a purchase at its pesos, a conversion at what it consumed. */
const price: ForeignWalkInput["priceInflow"] = ({ row: r, minor, source, consumed }) => {
  if (r.flow_kind === "opening_balance") return null;
  if (source === "purchase") return r.amount;
  if (source === "conversion") return consumed!.some((l) => l.costUnknown) ? null : consumed!.reduce((s, l) => s + l.clp, 0);
  return minor * 10;
};
const walk = (rows: ForeignWalkRow[], requests: ForeignWalkRequest[] = [], eventTimes: [number, string][] = [], feeCostToNet = true) =>
  walkForeignCashLots({ scope: SCOPE, rows, requests, eventTimes: new Map(eventTimes.map(([id, at]) => [id, Date.parse(at)])), priceInflow: price, feeCostToNet });

describe("walkForeignCashLots with money of unknown cost", () => {
  it("runs the opening balance first on its day, whatever its id, and consumes it first", () => {
    // The purchase that proved the shortfall has the lower id and the same day.
    const r = walk([spend(1, "2097-03-01", USD_A, STOCK, 60, "stock_buy"), opening(9, "2097-03-01", USD_A, 60), buyUsd(2, "2097-03-01", USD_A, 100, 90_000)]);
    expect(r.outflows[0]!.slices.map((s) => [s.acquireMovementId, s.minor, s.clp, s.costUnknown ?? false])).toEqual([[9, 6_000, 0, true]]);
    expect(r.queues.get(USD_A)!.map((s) => [s.acquireMovementId, s.minor, s.clp, s.costUnknown ?? false])).toEqual([[2, 10_000, 90_000, false]]);
    expect(r.inflows.map((i) => [i.row.id, i.clp])).toEqual([[9, null], [2, 90_000]]);
  });

  it("keeps the mark on every part cut from it and on what an own transfer carries", () => {
    const r = walk([
      opening(1, "2097-03-01", USD_A, 100),
      buyUsd(2, "2097-03-02", USD_A, 100, 90_000),
      spend(3, "2097-03-03", USD_A, CARD, 30, "pago_tarjeta"),
      spend(4, "2097-03-04", USD_A, USD_B, 120, null),
      spend(5, "2097-03-05", USD_B, CARD, 80, "pago_tarjeta"),
    ]);
    expect(r.outflows.map((o) => o.slices.map((s) => [s.minor, s.costUnknown ?? false]))).toEqual([
      [[3_000, true]],
      [[7_000, true], [5_000, false]],
      [[7_000, true], [1_000, false]],
    ]);
    // What is left on B came from the purchase: known, carried by the transfer.
    expect(r.queues.get(USD_B)!.map((s) => [s.minor, s.clp, s.costUnknown ?? false, s.carriedBy])).toEqual([[4_000, 36_000, false, 4]]);
  });

  it("lets a conversion out of such money be priced unknown too, when the caller says so", () => {
    const convert = row({ id: 3, occurred_on: "2097-03-03", from_account_id: USD_A, to_account_id: EUR, amount: 50, currency: "usd", counter_amount: 45, counter_currency: "eur" });
    const r = walk([opening(1, "2097-03-01", USD_A, 100), convert]);
    expect(r.queues.get(EUR)!.map((s) => [s.minor, s.source, s.costUnknown ?? false])).toEqual([[4_500, "conversion", true]]);
  });

  it("delivers a withdrawal's net at an unknown cost when its reservation holds any, under the fee-to-net split only", () => {
    const request: ForeignWalkRequest = {
      message_id: "<vitest-unknown-cost@test>",
      requested_at: "2097-03-05T15:00:00Z",
      gross_minor: 15_000,
      net_minor: 14_000,
      account_id: USD_A,
      booking: null,
    };
    const rows = [opening(1, "2097-03-01", USD_A, 100), buyUsd(2, "2097-03-02", USD_A, 100, 90_000)];
    const toNet = walk(rows, [request]).reservations.get(request.message_id)!;
    expect(toNet.net.every((s) => s.costUnknown === true && s.clp === 0)).toBe(true);
    expect(toNet.fee.map((s) => [s.minor, s.clp, s.costUnknown ?? false])).toEqual([[1_000, 0, false]]);
    // The tax walk: every slice keeps its own cost, known or not.
    const own = walk(rows, [request], [], false).reservations.get(request.message_id)!;
    expect(own.net.map((s) => [s.minor, s.clp, s.costUnknown ?? false])).toEqual([[10_000, 0, true], [4_000, 36_000, false]]);
    expect(own.fee.map((s) => [s.minor, s.clp, s.costUnknown ?? false])).toEqual([[1_000, 9_000, false]]);
  });

  it("still refuses money that nothing on file explains", () => {
    expect(() => walk([opening(1, "2097-03-01", USD_A, 50), spend(2, "2097-03-02", USD_A, STOCK, 60, "stock_buy")])).toThrow(/needs 60\.00 USD but only 50\.00 USD is there/);
  });
});

// The observado: 900 pesos in 2097, 950 in 2098, whatever the day.
const observadoOn = (currency: string, ymd: string) => {
  if (currency !== "usd") throw new Error(`no observado for ${currency}`);
  return ymd < "2098-01-01" ? 900 : 950;
};
const ipcLookup: OfficialIpcLookup = (month) => (month < "2096-01-01" || month > "2099-12-01" ? null : { variationPct: 0, indexPoints: 100, splicedRatio: null });
const options: ForeignFxTaxGainsOptions = { posture: "oficio_2573", purchaseCost: "observado", route: "idpc_1901", ipc: { latestMonth: "2099-12-01", lookup: ipcLookup } };

/** 100 dollars held before the documents; 60 spent on a stock in 2097, 100 bought and 120 spent in 2098, 10 spent in 2099. */
const STORY = [
  opening(1, "2097-06-01", USD_A, 100),
  spend(2, "2097-06-01", USD_A, STOCK, 60, "stock_buy"),
  buyUsd(3, "2098-02-01", USD_A, 100, 95_000),
  spend(4, "2098-03-01", USD_A, STOCK, 120, "stock_buy"),
  spend(5, "2099-03-01", USD_A, STOCK, 10, "stock_buy"),
];
const load = (openingCostClp?: (movementId: number) => number | null) => () =>
  foreignCashTaxDisposalsFromRows({ scope: SCOPE, rows: STORY, requests: [], eventTimes: new Map(), posture: "oficio_2573", purchaseCost: options.purchaseCost, observadoOn, openingCostClp });

describe("the exchange result on money of unknown cost", () => {
  it("marks each disposal with the amount it took from the unknown lot, and leaves the others whole", () => {
    const { disposals, openLots } = load()();
    expect(disposals.map((d) => [d.movementId, d.units, d.costUnknownUnits ?? 0, d.cost])).toEqual([
      [2, 60, 60, 0],
      [4, 120, 40, 80 * 950],
      [5, 10, 0, 10 * 950],
    ]);
    expect(openLots.map((l) => [l.units, l.cost, l.costUnknown ?? false])).toEqual([[10, 10 * 950, false]]);
  });

  it("refuses only the years that use that money: an earlier year and a later one compute", () => {
    expect(foreignFxTaxGainsForYear(2096, options, load()).disposals).toEqual([]);
    expect(() => foreignFxTaxGainsForYear(2097, options, load())).toThrow(ForeignCashCostUnknownError);
    expect(() => foreignFxTaxGainsForYear(2098, options, load())).toThrow(TaxLotCostUnknownError);
    const later = foreignFxTaxGainsForYear(2099, options, load());
    expect(later.disposals.map((d) => [d.movementId, d.costClp, d.gainClp])).toEqual([[5, 9_500, 0]]);
    try {
      foreignFxTaxGainsForYear(2097, options, load());
    } catch (e) {
      expect(e).toMatchObject({ date: "2097-06-01", units: 60, currency: "usd" });
      expect((e as Error).message).toMatch(/enter the day they were bought and the pesos paid/);
    }
  });

  it("computes every year once a person stated what the money cost: a purchase of its day, at the observado or at the pesos paid", () => {
    const stated = load(() => 85_000);
    expect(foreignFxTaxGainsForYear(2097, options, stated).disposals.map((d) => [d.costClp, d.gainClp])).toEqual([[60 * 900, 0]]);
    expect(foreignFxTaxGainsForYear(2098, options, stated).disposals.map((d) => [d.costClp, d.gainClp])).toEqual([[40 * 900 + 80 * 950, 40 * 50]]);
    const paid = () =>
      foreignCashTaxDisposalsFromRows({ scope: SCOPE, rows: STORY, requests: [], eventTimes: new Map(), posture: "oficio_2573", purchaseCost: "pesos_paid", observadoOn, openingCostClp: () => 85_000 });
    expect(foreignFxTaxGainsForYear(2097, { ...options, purchaseCost: "pesos_paid" }, paid).disposals.map((d) => d.costClp)).toEqual([51_000]);
  });
});
