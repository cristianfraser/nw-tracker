import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { equityTaxLotEventsFromRows, type EquityTaxLotRow } from "./equityTaxLotEvents.js";
import { foreignCashScope, loadForeignWalkRequests, loadForeignWalkRows } from "./foreignCashLotWalk.js";
import { foreignCashTaxDisposalsFromRows } from "./foreignCashTaxLotEvents.js";
import { movementEventTimesMs, recordMovementEventTime } from "./movementEventTimes.js";
import { inStatedOrder } from "./movementStatedOrder.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { realizeTaxLots } from "./taxLots.js";

/** One day's documents read in any order give the same lots (`movementStatedOrder.ts`). */
describe("the stated order of a day's movements", () => {
  const created: { account_id: number; asset_group_id: number; created_leaf_bucket: boolean }[] = [];
  const written: number[] = [];
  let usd = 0;
  let pesos = 0;
  let stock = 0;

  const account = (slug: string, body: Record<string, unknown>) => {
    const a = createPanelAccount({ account: { name: `Vitest ${slug}`, bucket_slug: "cash_savings", category_slug: slug, exclude_from_group_totals: true, ...body } as Parameters<typeof createPanelAccount>[0]["account"] });
    created.push(a);
    return a.account_id;
  };

  beforeAll(() => {
    usd = account("vitest_stated_usd", { account_type: "foreign_cash", currency: "usd" });
    pesos = account("vitest_stated_clp", { account_type: "clp_cash" });
    stock = account("vitest_stated_other", { account_type: "clp_cash" });
  });
  afterEach(() => void deleteMovements(written.splice(0)));
  afterAll(() => {
    for (const c of created) {
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(c.account_id);
      if (c.created_leaf_bucket) db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(c.asset_group_id);
    }
  });

  type Doc = { at?: string; write: () => number };
  const buyUsd = (on: string, dollars: number, clp: number, at?: string): Doc => ({
    at,
    write: () => insertMovement({ fromAccountId: pesos, toAccountId: usd, amount: clp, currency: "clp", counterAmount: dollars, counterCurrency: "usd", occurredOn: on, flowKind: "fx_exchange" }),
  });
  const spendUsd = (on: string, dollars: number, at?: string): Doc => ({
    at,
    write: () => insertMovement({ fromAccountId: usd, toAccountId: pesos, amount: dollars, currency: "usd", occurredOn: on, flowKind: "pago_tarjeta" }),
  });
  const fee = (on: string, dollars: number, at?: string): Doc => ({ at, write: () => insertMovement({ accountId: usd, amount: dollars, currency: "usd", occurredOn: on, flowKind: "cash_fee" }) });

  const permutations = <T,>(xs: readonly T[]): T[][] => (xs.length < 2 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));

  /** The tax lots after the documents arrive in this order, with no id in them. */
  const lotsOf = (docs: readonly Doc[]) => {
    for (const d of docs) {
      const id = d.write();
      written.push(id);
      if (d.at) recordMovementEventTime(id, d.at, "broker_mail", `<vitest-stated-${id}@test>`);
    }
    const scope = foreignCashScope([usd]);
    const { disposals } = foreignCashTaxDisposalsFromRows({
      scope,
      rows: loadForeignWalkRows(scope),
      requests: loadForeignWalkRequests(scope),
      eventTimes: movementEventTimesMs(),
      posture: "oficio_2573",
      purchaseCost: "pesos_paid",
      observadoOn: () => 1000,
    });
    deleteMovements(written.splice(0));
    return disposals.map((d) => [d.date, d.tag, d.units, Math.round(d.cost), Math.round(d.gain), d.slices.map((s) => s.acquiredOn)]);
  };
  const inEveryOrder = (docs: readonly Doc[]) => {
    const all = permutations(docs).map(lotsOf);
    for (const one of all) expect(one).toEqual(all[0]);
    return all[0]!;
  };

  it("gives two sales of one day the lots their times say", () => {
    const lots = inEveryOrder([
      buyUsd("2097-01-04", 100, 80_000),
      buyUsd("2097-01-05", 100, 90_000),
      spendUsd("2097-02-01", 60, "2097-02-01T18:00:00Z"),
      spendUsd("2097-02-01", 90, "2097-02-01T12:00:00Z"),
    ]);
    expect(lots).toEqual([
      ["2097-02-01", "realized", 90, 72_000, 18_000, ["2097-01-04"]],
      ["2097-02-01", "realized", 60, 53_000, 7_000, ["2097-01-04", "2097-01-05"]],
    ]);
  });

  it("takes the earliest of two mails of one movement as its time, whichever is read first", () => {
    const mails = [["2097-02-01T12:00:00Z", "<vitest-twin-b@test>"], ["2097-02-01T18:00:00Z", "<vitest-twin-a@test>"], ["2097-02-01T08:00:00-04:00", "<vitest-twin-a2@test>"]] as const;
    for (const order of permutations(mails)) {
      const id = buyUsd("2097-02-01", 10, 9_000).write();
      written.push(id);
      for (const [at, message] of order) recordMovementEventTime(id, at, "broker_mail", message);
      expect(db.prepare(`SELECT occurred_at, message_id FROM movement_event_times WHERE movement_id = ?`).get(id)).toEqual({ occurred_at: "2097-02-01T12:00:00.000Z", message_id: "<vitest-twin-a2@test>" });
    }
  });

  it("puts the same purchases in the same year when the ones tied are spent across a year end", () => {
    // Two purchases of one day with no time and other prices; one spent in December, the other in January.
    const lots = inEveryOrder([buyUsd("2097-12-01", 100, 90_000), buyUsd("2097-12-01", 100, 70_000), spendUsd("2097-12-30", 100), spendUsd("2098-01-02", 100)]);
    expect(lots.map((l) => [l[0], l[3]])).toEqual([["2097-12-30", 90_000], ["2098-01-02", 70_000]]);
  });

  it("charges a fee tied with a sale the same lost cost", () => {
    const lots = inEveryOrder([buyUsd("2097-01-04", 100, 80_000), buyUsd("2097-01-05", 100, 95_000), fee("2097-02-01", 10), spendUsd("2097-02-01", 95)]);
    expect(lots).toEqual([
      ["2097-02-01", "realized", 95, 76_000, 19_000, ["2097-01-04"]],
      ["2097-02-01", "fee", 10, 8_750, -8_750, ["2097-01-04", "2097-01-05"]],
    ]);
  });

  it("matches shares bought twice in one day the same way", () => {
    const buy = (occurredOn: string, units: number, amount: number) =>
      insertMovement({ fromAccountId: usd, toAccountId: stock, amount, currency: "usd", occurredOn, unitsDelta: units, flowKind: "stock_buy" });
    const sell = () => insertMovement({ fromAccountId: stock, toAccountId: usd, amount: 500, currency: "usd", occurredOn: "2097-04-01", unitsDelta: 3, flowKind: "stock_sell" });
    const docs = [() => buy("2097-03-01", 3, 300), () => buy("2097-03-01", 3, 330), sell];
    const costs = permutations(docs).map((p) => {
      for (const d of p) written.push(d());
      const rows = inStatedOrder(
        db
          .prepare(`SELECT id, occurred_on, account_id, from_account_id, to_account_id, flow_kind, amount_minor / 100.0 AS amount, currency, units_delta FROM movements WHERE ? IN (from_account_id, to_account_id)`)
          .all(stock) as EquityTaxLotRow[]
      );
      deleteMovements(written.splice(0));
      return realizeTaxLots(equityTaxLotEventsFromRows(stock, rows).events, "fifo").disposals.map((d) => d.cost);
    });
    expect(new Set(costs.map((c) => c.join()))).toEqual(new Set(["330"]));
  });

  it("spends the shares held before the first document first, although a purchase of that day has a time", () => {
    const docs = [
      () => insertMovement({ accountId: stock, amount: 0, currency: "usd", occurredOn: "2097-03-01", unitsDelta: 2, flowKind: "opening_units" }),
      () => {
        const id = insertMovement({ fromAccountId: usd, toAccountId: stock, amount: 300, currency: "usd", occurredOn: "2097-03-01", unitsDelta: 3, flowKind: "stock_buy" });
        recordMovementEventTime(id, "2097-03-01T12:00:00Z", "broker_mail", "<vitest-stated-opening@test>");
        return id;
      },
      () => insertMovement({ fromAccountId: stock, toAccountId: usd, amount: 500, currency: "usd", occurredOn: "2097-04-01", unitsDelta: 2, flowKind: "stock_sell" }),
    ];
    for (const p of permutations(docs)) {
      for (const d of p) written.push(d());
      const rows = inStatedOrder(
        db
          .prepare(`SELECT id, occurred_on, account_id, from_account_id, to_account_id, flow_kind, amount_minor / 100.0 AS amount, currency, units_delta FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`)
          .all(stock) as EquityTaxLotRow[]
      );
      deleteMovements(written.splice(0));
      const [sale] = realizeTaxLots(equityTaxLotEventsFromRows(stock, rows, undefined, () => false).events, "fifo").disposals;
      expect(sale?.costUnknownUnits).toBe(2);
    }
  });
});
