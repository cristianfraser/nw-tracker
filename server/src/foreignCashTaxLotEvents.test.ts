import { describe, expect, it } from "vitest";
import type { ForeignWalkRequest, ForeignWalkRow } from "./foreignCashLotWalk.js";
import { foreignCashTaxDisposalsFromRows, type ForeignFxPosture, type ForeignPurchaseCost } from "./foreignCashTaxLotEvents.js";

const USD = 8001;
const CLP = 8002;
const STOCK = 8003;
const CARD = 8004;
const BANK_USD = 8005;
const SCOPE = new Map([[USD, "usd"], [BANK_USD, "usd"]]);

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

const ROWS: ForeignWalkRow[] = [
  // Buy 1.000 dollars for 950.000 pesos on a day the observado is 940.
  row({ id: 1, occurred_on: "2026-03-03", from_account_id: CLP, to_account_id: USD, flow_kind: "fx_exchange", amount: 950_000, currency: "clp", counter_amount: 1000, counter_currency: "usd" }),
  // Spend 600 of them on a stock when the observado is 960.
  row({ id: 2, occurred_on: "2026-03-05", from_account_id: USD, to_account_id: STOCK, flow_kind: "stock_buy", amount: 600, currency: "usd", units_delta: 1 }),
  // A 10-dollar dividend arrives at 970.
  row({ id: 3, occurred_on: "2026-06-10", from_account_id: STOCK, to_account_id: USD, flow_kind: "dividend_payout", amount: 10, currency: "usd" }),
];
const OBSERVADO: Record<string, number> = {
  "2026-03-03": 940,
  "2026-03-05": 960,
  "2026-06-10": 970,
  "2026-07-01": 980,
  "2026-07-02": 985,
  "2026-07-03": 990,
  "2026-07-04": 1000,
};
const observadoOn = (currency: string, d: string) => {
  if (currency !== "usd") throw new Error(`no observado for ${currency}`);
  const v = OBSERVADO[d];
  if (v == null) throw new Error(`no observado for ${d}`);
  return v;
};

function run(
  rows: ForeignWalkRow[],
  o: { posture?: ForeignFxPosture; purchaseCost?: ForeignPurchaseCost; requests?: ForeignWalkRequest[]; times?: [number, string][] } = {}
) {
  return foreignCashTaxDisposalsFromRows({
    scope: SCOPE,
    rows,
    requests: o.requests ?? [],
    eventTimes: new Map((o.times ?? []).map(([id, at]) => [id, Date.parse(at)])),
    posture: o.posture ?? "oficio_2573",
    purchaseCost: o.purchaseCost ?? "observado",
    observadoOn,
  });
}

describe("foreignCashTaxDisposalsFromRows", () => {
  it("under Oficio 2573 spending dollars on a stock realizes the exchange difference", () => {
    const { disposals, openLots } = run(ROWS);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ accountId: USD, movementId: 2, units: 600, proceeds: 576_000, cost: 564_000, gain: 12_000, tag: "realized" });
    expect(disposals[0]!.slices).toEqual([{ acquiredOn: "2026-03-03", acquireMovementId: 1, units: 600, cost: 564_000 }]);
    expect(openLots.map((l) => [l.accountId, l.units, l.cost])).toEqual([
      [USD, 400, 376_000],
      [USD, 10, 9_700],
    ]);
  });

  it("under Oficio 2390 the same purchase is deferred, and pesos paid can be the cost", () => {
    const { disposals } = run(ROWS, { posture: "oficio_2390", purchaseCost: "pesos_paid" });
    expect(disposals[0]).toMatchObject({ cost: 570_000, tag: "deferred" });
  });

  const payment = row({ id: 4, occurred_on: "2026-07-01", from_account_id: USD, to_account_id: CARD, flow_kind: "pago_tarjeta", amount: 100, currency: "usd" });

  it.each([
    ["oficio_2573", "realized"],
    ["oficio_2390", "realized"],
    ["none", "deferred"],
  ] as const)("a card payment in dollars under %s is %s at the observado of its day", (posture, tag) => {
    const { disposals } = run([...ROWS, payment], { posture });
    const d = disposals.find((x) => x.movementId === 4)!;
    expect(d).toMatchObject({ units: 100, proceeds: 98_000, cost: 94_000, gain: 4_000, tag });
  });

  it.each([
    ["oficio_2573", "realized"],
    ["oficio_2390", "realized"],
    ["none", "deferred"],
  ] as const)("dollars spent from the account (a single-leg debit) under %s are %s at the observado of their day", (posture, tag) => {
    const spent = row({ id: 9, occurred_on: "2026-07-01", account_id: USD, flow_kind: "withdrawal", amount: 100, currency: "usd" });
    const { disposals } = run([...ROWS, spent], { posture });
    expect(disposals.find((x) => x.movementId === 9)).toMatchObject({ units: 100, proceeds: 98_000, cost: 94_000, gain: 4_000, tag });
  });

  it("a fee leaves at zero proceeds, tagged fee, with the cost it consumed", () => {
    const fee = row({ id: 5, occurred_on: "2026-07-01", account_id: USD, flow_kind: "cash_fee", amount: 10, currency: "usd" });
    const { disposals } = run([...ROWS, fee]);
    expect(disposals.find((x) => x.movementId === 5)).toMatchObject({ units: 10, proceeds: 0, cost: 9_400, gain: -9_400, tag: "fee" });
  });

  it("an own transfer carries the original date and cost, and the destination consumes FIFO", () => {
    const secondBuy = row({ id: 6, occurred_on: "2026-07-01", from_account_id: CLP, to_account_id: USD, flow_kind: "fx_exchange", amount: 100_000, currency: "clp", counter_amount: 100, counter_currency: "usd" });
    const wire = row({ id: 7, occurred_on: "2026-07-02", from_account_id: USD, to_account_id: BANK_USD, amount: 510, currency: "usd" });
    const bankPayment = row({ id: 8, occurred_on: "2026-07-03", from_account_id: BANK_USD, to_account_id: CARD, flow_kind: "pago_tarjeta", amount: 450, currency: "usd" });
    const { disposals, openLots } = run([...ROWS, secondBuy, wire, bankPayment]);
    expect(disposals.map((d) => d.movementId)).toEqual([2, 8]);
    const d = disposals[1]!;
    // 400 of the first purchase (at 940), the 10-dollar dividend (at 970), 40 of the second (at 980).
    expect(d.slices).toEqual([
      { acquiredOn: "2026-03-03", acquireMovementId: 1, units: 400, cost: 376_000 },
      { acquiredOn: "2026-06-10", acquireMovementId: 3, units: 10, cost: 9_700 },
      { acquiredOn: "2026-07-01", acquireMovementId: 6, units: 40, cost: 39_200 },
    ]);
    expect(d).toMatchObject({ accountId: BANK_USD, proceeds: 445_500, cost: 424_900, tag: "realized" });
    expect(openLots).toEqual([{ accountId: BANK_USD, currency: "usd", acquiredOn: "2026-07-01", acquireMovementId: 6, units: 60, cost: 58_800 }]);
  });

  it("a withdrawal request reserves its dollars, so a buy after it cannot spend them", () => {
    const rows = [
      row({ id: 10, occurred_on: "2026-07-01", from_account_id: CLP, to_account_id: USD, flow_kind: "fx_exchange", amount: 98_000, currency: "clp", counter_amount: 100, counter_currency: "usd" }),
      row({ id: 11, occurred_on: "2026-07-02", from_account_id: USD, to_account_id: STOCK, flow_kind: "stock_buy", amount: 10, currency: "usd", units_delta: 1 }),
    ];
    const request: ForeignWalkRequest = { message_id: "<r@test>", requested_at: "2026-07-01T20:00:00Z", gross_minor: 10_000, net_minor: 9_000, account_id: USD, booking: null };
    expect(() => run(rows, { requests: [request], times: [[10, "2026-07-01T15:00:00Z"]] })).toThrow(/needs 10\.00 USD but only 0\.00 USD/);
  });

  it("a booked withdrawal's fee keeps its own cost; the delivered dollars carry only theirs", () => {
    const rows = [
      row({ id: 20, occurred_on: "2026-07-01", from_account_id: CLP, to_account_id: USD, flow_kind: "fx_exchange", amount: 98_000, currency: "clp", counter_amount: 100, counter_currency: "usd" }),
      row({ id: 21, occurred_on: "2026-07-02", account_id: USD, flow_kind: "cash_fee", amount: 10, currency: "usd" }),
      row({ id: 22, occurred_on: "2026-07-02", from_account_id: USD, to_account_id: BANK_USD, amount: 90, currency: "usd" }),
      row({ id: 23, occurred_on: "2026-07-03", from_account_id: BANK_USD, to_account_id: CARD, flow_kind: "pago_tarjeta", amount: 90, currency: "usd" }),
    ];
    const request: ForeignWalkRequest = { message_id: "<w@test>", requested_at: "2026-07-01T20:00:00Z", gross_minor: 10_000, net_minor: 9_000, account_id: USD, booking: { transfer_movement_id: 22, fee_movement_id: 21 } };
    const { disposals, openLots } = run(rows, { requests: [request], times: [[20, "2026-07-01T15:00:00Z"]] });
    expect(disposals.map((d) => d.movementId)).toEqual([21, 23]);
    // The fee's 10 dollars cost 10 × 980; the payment's 90 cost 90 × 980 — the fee is not in them.
    expect(disposals[0]).toMatchObject({ tag: "fee", units: 10, proceeds: 0, cost: 9_800, gain: -9_800 });
    expect(disposals[0]!.slices).toEqual([{ acquiredOn: "2026-07-01", acquireMovementId: 20, units: 10, cost: 9_800 }]);
    expect(disposals[1]).toMatchObject({ tag: "realized", units: 90, proceeds: 89_100, cost: 88_200, gain: 900 });
    expect(disposals[1]!.slices).toEqual([{ acquiredOn: "2026-07-01", acquireMovementId: 20, units: 90, cost: 88_200 }]);
    expect(openLots).toEqual([]);
  });

  it("a reconversion to pesos realizes under every posture but none", () => {
    const back = row({ id: 12, occurred_on: "2026-07-04", from_account_id: USD, to_account_id: CLP, amount: 100, currency: "usd", counter_amount: 100_000, counter_currency: "clp" });
    for (const [posture, tag] of [["oficio_2573", "realized"], ["oficio_2390", "realized"], ["none", "deferred"]] as const) {
      const { disposals } = run([...ROWS, back], { posture });
      expect(disposals.find((x) => x.movementId === 12)).toMatchObject({ units: 100, proceeds: 100_000, cost: 94_000, tag });
    }
  });

  it("dollars paying a card in euros (a euro counter leg) are used: realized at the dollar's observado", () => {
    const euroCard = row({ id: 14, occurred_on: "2026-07-03", from_account_id: USD, to_account_id: CARD, flow_kind: "pago_tarjeta", amount: 110, currency: "usd", counter_amount: 100, counter_currency: "eur" });
    for (const [posture, tag] of [["oficio_2573", "realized"], ["oficio_2390", "realized"], ["none", "deferred"]] as const) {
      const { disposals } = run([...ROWS, euroCard], { posture });
      expect(disposals.find((x) => x.movementId === 14)).toMatchObject({ units: 110, proceeds: 108_900, cost: 103_400, tag });
    }
  });

  it("throws on a movement it does not know", () => {
    const odd = row({ id: 9, occurred_on: "2026-03-06", from_account_id: USD, to_account_id: CARD, flow_kind: null, amount: 5, currency: "eur", counter_amount: 5, counter_currency: "usd" });
    expect(() => run([...ROWS, odd])).toThrow(/movement 9/);
    const noDollars = row({ id: 13, occurred_on: "2026-03-06", account_id: USD, flow_kind: null, amount: 5, currency: "clp" });
    expect(() => run([...ROWS, noDollars])).toThrow(/movement 13/);
  });
});

describe("foreignCashTaxDisposalsFromRows with euros", () => {
  const EUR = 8006;
  const scope = new Map<number, string>([[USD, "usd"], [EUR, "eur"]]);
  // Euro observado: 1.000 on the purchase, 1.050 / 1.040 / 1.020 later; the dollar's on the conversion day 960.
  const EUR_OBSERVADO: Record<string, number> = { "2026-04-01": 1000, "2026-04-10": 1050, "2026-04-20": 1040, "2026-04-25": 1020 };
  const observado = (currency: string, d: string) => {
    const v = currency === "eur" ? EUR_OBSERVADO[d] : currency === "usd" ? { "2026-04-25": 960 }[d] : undefined;
    if (v == null) throw new Error(`no ${currency} observado for ${d}`);
    return v;
  };
  const rows: ForeignWalkRow[] = [
    // 1.000 euros bought for 1.010.000 pesos.
    row({ id: 30, occurred_on: "2026-04-01", from_account_id: CLP, to_account_id: EUR, flow_kind: "fx_exchange", amount: 1_010_000, currency: "clp", counter_amount: 1000, counter_currency: "eur" }),
    // 300 euros pay a card; 200 go back to pesos; 100 are converted into 106 dollars.
    row({ id: 31, occurred_on: "2026-04-10", from_account_id: EUR, to_account_id: CARD, flow_kind: "pago_tarjeta", amount: 300, currency: "eur" }),
    row({ id: 32, occurred_on: "2026-04-20", from_account_id: EUR, to_account_id: CLP, flow_kind: "fx_exchange", amount: 200, currency: "eur", counter_amount: 208_000, counter_currency: "clp" }),
    row({ id: 33, occurred_on: "2026-04-25", from_account_id: EUR, to_account_id: USD, flow_kind: "fx_exchange", amount: 100, currency: "eur", counter_amount: 106, counter_currency: "usd" }),
  ];
  const runEur = (posture: ForeignFxPosture, purchaseCost: ForeignPurchaseCost = "observado") =>
    foreignCashTaxDisposalsFromRows({ scope, rows, requests: [], eventTimes: new Map(), posture, purchaseCost, observadoOn: observado });

  it("prices euro lots at the euro observado of the purchase and of each disposal", () => {
    const { disposals, openLots } = runEur("oficio_2573");
    expect(disposals.map((d) => [d.movementId, d.currency, d.units, d.proceeds, d.cost, d.gain, d.tag])).toEqual([
      [31, "eur", 300, 315_000, 300_000, 15_000, "realized"],
      [32, "eur", 200, 208_000, 200_000, 8_000, "realized"],
      [33, "eur", 100, 102_000, 100_000, 2_000, "realized"],
    ]);
    // The conversion bought 106 dollars at their own observado (960), whatever the cost option.
    expect(openLots).toEqual([
      { accountId: USD, currency: "usd", acquiredOn: "2026-04-25", acquireMovementId: 33, units: 106, cost: 101_760 },
      { accountId: EUR, currency: "eur", acquiredOn: "2026-04-01", acquireMovementId: 30, units: 400, cost: 400_000 },
    ]);
    expect(runEur("oficio_2573", "pesos_paid").openLots[0]!.cost).toBe(101_760);
  });

  it("pesos paid sets the euro cost; a conversion defers only under none", () => {
    const paid = runEur("oficio_2390", "pesos_paid");
    expect(paid.disposals.find((d) => d.movementId === 31)).toMatchObject({ cost: 303_000, tag: "realized" });
    expect(runEur("oficio_2390").disposals.find((d) => d.movementId === 33)!.tag).toBe("realized");
    expect(runEur("none").disposals.map((d) => d.tag)).toEqual(["deferred", "deferred", "deferred"]);
  });

  it("throws for a currency the Banco Central does not publish", () => {
    const uf = new Map<number, string>([[EUR, "uf"]]);
    const ufRows = [row({ id: 40, occurred_on: "2026-04-01", from_account_id: CLP, to_account_id: EUR, flow_kind: "fx_exchange", amount: 10_000, currency: "clp", counter_amount: 10, counter_currency: "uf" })];
    expect(() =>
      foreignCashTaxDisposalsFromRows({ scope: uf, rows: ufRows, requests: [], eventTimes: new Map(), posture: "oficio_2573", purchaseCost: "observado", observadoOn: observado })
    ).toThrow(/no uf observado/);
  });
});
