import { describe, expect, it } from "vitest";
import { brokerHoldingsKind, type BrokerNotification } from "nw-tracker-contracts";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { applyBrokerHoldings } from "./brokerHoldings.js";
import { equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { db } from "./db.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import {
  positionOpeningHolding,
  removePositionOpeningByHand,
  settlePositionOpening,
  settlePositionOpeningsAtCash,
  supplyPositionOpeningByHand,
  PositionOpeningInputError,
} from "./positionOpeningHoldings.js";
import { reportPositionOpenings } from "./positionOpeningCondition.js";
import { positionOpeningHoldingDto, historyMissingBeforeDay } from "./positionOpeningView.js";
import { insertMovement } from "./movementWrites.js";
import { equityAccountDisposalFacts } from "./taxFacts/disposals.js";
import { holdingTransactionFacts } from "./taxFacts/fundHoldings.js";
import { realizeTaxLots, TaxLotCostUnknownError } from "./taxLots.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

/** A registered synthetic symbol no account holds. */
const TICKER = "ZZOPENTEST";
const day = (n: number) => `2098-06-${String(n).padStart(2, "0")}`;
const at = (n: number) => `${day(n)}T16:00:00Z`;

class Rollback extends Error {}

/** Run on an install with no broker account and put everything back: the body's writes are rolled back. */
function onCleanInstall<T>(body: () => T): T {
  let out: T | undefined;
  try {
    db.transaction(() => {
      db.prepare(`DELETE FROM account_roles WHERE role = 'broker_cash'`).run();
      db.prepare(
        `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
         VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'yahoo', '2098-01-01T00:00:00.000Z')`
      ).run(TICKER, TICKER);
      out = body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out as T;
}

const mail = (id: string, n: Pick<BrokerNotification, "kind" | "subject" | "occurred_at"> & Partial<BrokerNotification>) =>
  brokerNotification({ ticker: TICKER, currency: "usd", message_id: `<vitest-opening-${id}@test>`, ...n });
const buy = (id: string, d: number, units: number, amount: number) =>
  mail(id, { kind: "buy", subject: `Invertiste US $${amount} dólares en ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(d) });
const sell = (id: string, d: number, units: number, amount: number) =>
  mail(id, { kind: "sell", subject: `Vendiste US $${amount} dólares de ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(d) });
const dividend = (id: string, d: number, amount: number) =>
  mail(id, { kind: "dividend", subject: `Recibiste un dividendo de ${TICKER}`, amount, occurred_at: at(d) });

const send = (notifications: BrokerNotification[]) => applyBrokerNotifications({ broker: "fintual", notifications });
const position = (): number => {
  const ids = accountsWithEquityTicker(TICKER);
  if (ids.length !== 1 || ids[0] == null) throw new Error(`expected one ${TICKER} position, found ${ids.length}`);
  return ids[0];
};
const units = () => equityShareUnitsThroughYmd(position(), "2099-01-01");

/** The ledger of everything the mails touched, with accounts by name: the same for any order of arrival. */
function ledger(): unknown {
  const names = `(SELECT name FROM accounts WHERE id = `;
  const movements = db
    .prepare(
      `SELECT m.occurred_on, m.flow_kind, m.units_delta, m.amount_minor, m.currency,
              ${names}m.account_id) AS account, ${names}m.from_account_id) AS from_account, ${names}m.to_account_id) AS to_account
       FROM movements m
       WHERE @p IN (m.account_id, m.from_account_id, m.to_account_id)
       ORDER BY m.occurred_on, m.flow_kind, m.units_delta, m.amount_minor`
    )
    .all({ p: position() });
  const h = positionOpeningHolding(position());
  const opening =
    h == null
      ? null
      : { known_from_day: h.known_from_day, basis: h.basis, units: h.units, closed_by: h.closed_by, has_entry: h.movement_id != null, evidence: db.prepare(`SELECT kind, day, implied_units FROM position_opening_evidence WHERE holding_id = ? ORDER BY day, kind`).all(h.id) };
  return { movements, opening, condition: hasOpenAppMessage("position-opening:fintual") };
}

/** A dividend and a sale before any purchase on file, a purchase, and a sale of more than it left. */
const story = () => [dividend("d1", 2, 1.5), sell("s1", 3, 3, 90), buy("b1", 5, 2, 50), sell("s2", 8, 4, 130)];

describe("a position whose history starts before its first document", () => {
  it("books the dividend and the sales, never holds negative shares, and records the least the documents prove", () => {
    onCleanInstall(() => {
      const details = send(story());
      expect(details.written).toBe(4);
      expect(units()).toBe(0);
      // Three shares sold before any purchase, then four sold with two on file: five were held before.
      expect(positionOpeningHolding(position())).toMatchObject({ basis: "implied", units: 5, known_from_day: day(5), closed_at: null });
      expect(details.position_openings).toEqual([{ account_id: position(), known_from_day: day(5), implied_units: 5 }]);
      expect(hasOpenAppMessage("position-opening:fintual")).toBe(true);
      expect(historyMissingBeforeDay(position())).toBe(day(2));
      expect(positionOpeningHoldingDto(position())).toMatchObject({ missing: true, basis: "implied", units: 5, cost_known: false, by_hand: null, first_document_day: day(2) });
      // The shares held on each day are never below zero.
      for (let d = 1; d <= 9; d += 1) expect(equityShareUnitsThroughYmd(position(), day(d))).toBeGreaterThanOrEqual(0);
    });
  });

  it("gives the same ledger whatever order the mails arrive in, in one run or several", () => {
    const [d1, s1, b1, s2] = story() as [BrokerNotification, BrokerNotification, BrokerNotification, BrokerNotification];
    const atOnce = onCleanInstall(() => {
      send([d1, s1, b1, s2]);
      return ledger();
    });
    const reversed = onCleanInstall(() => {
      send([s2, b1, s1, d1]);
      return ledger();
    });
    const acrossRuns = onCleanInstall(() => {
      send([s2]);
      send([d1, b1]);
      send([s1]);
      // A run that repeats everything changes nothing.
      send([d1, s1, b1, s2]);
      return ledger();
    });
    expect(reversed).toEqual(atOnce);
    expect(acrossRuns).toEqual(atOnce);
  });

  it("is replaced by the purchase's own document when it arrives, and the condition ends", () => {
    const missing = buy("b0", 1, 5, 100);
    const complete = onCleanInstall(() => {
      send([missing, ...story()]);
      return ledger();
    });
    onCleanInstall(() => {
      send(story());
      send([missing]);
      expect(ledger()).toEqual(complete);
      expect(positionOpeningHolding(position())).toBeNull();
      expect(hasOpenAppMessage("position-opening:fintual")).toBe(false);
      expect(historyMissingBeforeDay(position())).toBeNull();
      expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE flow_kind = 'opening_units' AND account_id = ?`).get(position())).toEqual({ n: 0 });
    });
  });

  it("is sized by the broker's signed-in read: the shares it states less the ones on file", () => {
    onCleanInstall(() => {
      // A dividend only: nothing sizes the earlier shares.
      send([dividend("d1", 2, 1.5)]);
      expect(positionOpeningHolding(position())).toMatchObject({ basis: "none", units: 0, closed_at: null });
      expect(units()).toBe(0);
      send([buy("b1", 5, 2, 50)]);
      const payload = brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: `${day(20)}T12:00:00-04:00`, holdings: [{ symbol: TICKER, shares: "7" }] });
      applyBrokerHoldings(payload, "vitest-opening-read");
      expect(positionOpeningHolding(position())).toMatchObject({ basis: "broker_read", units: 5, closed_by: "broker_read" });
      expect(units()).toBe(7);
      expect(hasOpenAppMessage("position-opening:fintual")).toBe(false);
      expect(positionOpeningHoldingDto(position())).toMatchObject({ missing: false, cost_known: false });
      // The read's verdict is taken with the opening shares counted: no difference.
      const again = applyBrokerHoldings(payload, "vitest-opening-read-2");
      expect(again.verdicts.find((v) => v.symbol === TICKER)).toMatchObject({ status: "ok" });
    });
  });

  it("is supplied by hand, and a later document of the same purchase takes the entry's place", () => {
    onCleanInstall(() => {
      send(story());
      const id = position();
      // Fewer shares than the documents prove, a cost without its day, a day after the first document: refused.
      expect(() => supplyPositionOpeningByHand(id, { units: 4, acquired_on: null, cost: null, cost_currency: null })).toThrow(PositionOpeningInputError);
      expect(() => supplyPositionOpeningByHand(id, { units: 5, acquired_on: null, cost: 100, cost_currency: "usd" })).toThrow(PositionOpeningInputError);
      expect(() => supplyPositionOpeningByHand(id, { units: 5, acquired_on: day(4), cost: null, cost_currency: null })).toThrow(PositionOpeningInputError);
      expect(positionOpeningHolding(id)).toMatchObject({ basis: "implied", units: 5, manual_units: null });

      supplyPositionOpeningByHand(id, { units: 5, acquired_on: day(1), cost: 100, cost_currency: "usd" });
      reportPositionOpenings(["fintual"]);
      expect(positionOpeningHolding(id)).toMatchObject({ basis: "manual", units: 5, closed_by: "manual" });
      expect(positionOpeningHoldingDto(id)).toMatchObject({ missing: false, cost_known: true, by_hand: { units: 5, acquired_on: day(1), cost: { value: 100, currency: "usd" } } });
      expect(hasOpenAppMessage("position-opening:fintual")).toBe(false);
      expect(units()).toBe(0);

      // The entry removed: back to what the documents prove.
      removePositionOpeningByHand(id);
      expect(positionOpeningHolding(id)).toMatchObject({ basis: "implied", units: 5, closed_at: null });

      // Entered again, then the purchase's document arrives: one purchase in the ledger, the document's.
      supplyPositionOpeningByHand(id, { units: 5, acquired_on: day(1), cost: 100, cost_currency: "usd" });
      send([buy("b0", 1, 5, 100)]);
      expect(positionOpeningHolding(id)).toBeNull();
      expect(units()).toBe(0);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE flow_kind = 'opening_units' AND account_id = ?`).get(id)).toEqual({ n: 0 });
    });
  });

  it("gives the tax pages no cost for shares with no purchase on file: a result on them is refused until the cost is stated", () => {
    onCleanInstall(() => {
      send(story());
      const id = position();
      const lots = realizeTaxLots(loadEquityTaxLotEvents(id).events, "fifo");
      expect(lots.disposals.map((d) => d.costUnknownUnits)).toEqual([3, 2]);
      const window = { fromYmd: "2098-01-01", throughYmd: "2098-12-31" };
      const accounts = [{ accountId: id, accountName: TICKER, ticker: TICKER }];
      expect(() => equityAccountDisposalFacts(window, { method: "fifo", accounts })).toThrow(TaxLotCostUnknownError);
      expect(() => holdingTransactionFacts(window, position())).toThrow(TaxLotCostUnknownError);
      // Another year's return has no disposal of them and is not held back.
      expect(equityAccountDisposalFacts({ fromYmd: "2097-01-01", throughYmd: "2097-12-31" }, { method: "fifo", accounts })[0]!.disposals).toEqual([]);

      supplyPositionOpeningByHand(id, { units: 5, acquired_on: day(1), cost: 100, cost_currency: "usd" });
      const known = equityAccountDisposalFacts(window, { method: "fifo", accounts })[0]!.disposals;
      expect(known.reduce((s, d) => s + d.cost, 0)).toBeCloseTo(150, 6);
    });
  });
});

describe("a position with a split, or traded at two brokers", () => {
  it("refuses a person's shares from before a split on file, which never multiplied them", () => {
    onCleanInstall(() => {
      send([buy("b1", 5, 2, 50)]);
      insertMovement({ accountId: position(), amount: 0, currency: "usd", occurredOn: day(6), note: "vitest split", unitsDelta: 2, flowKind: "stock_split" });
      send([sell("s2", 8, 6, 130)]);
      expect(positionOpeningHolding(position())).toMatchObject({ basis: "implied", units: 2 });
      expect(() => supplyPositionOpeningByHand(position(), { units: 2, acquired_on: day(1), cost: 40, cost_currency: "usd" })).toThrow(PositionOpeningInputError);
      expect(positionOpeningHolding(position())).toMatchObject({ basis: "implied", units: 2 });
    });
  });

  it("stays with the broker whose movement proves the shares, and appears once, whichever import settles it", () => {
    onCleanInstall(() => {
      send([sell("s1", 3, 3, 90)]);
      const first = positionOpeningHolding(position())!.cash_account_id!;
      const group = db.prepare(`SELECT asset_group_id AS id FROM accounts WHERE id = ?`).get(first) as { id: number };
      const second = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, 'vitest other broker cash')`).run(group.id).lastInsertRowid);
      insertMovement({ fromAccountId: second, toAccountId: position(), amount: 10, currency: "usd", occurredOn: day(5), note: "vitest buy", unitsDelta: 1, flowKind: "stock_buy" });
      expect(settlePositionOpening(position(), second)?.cash_account_id).toBe(first);
      expect(settlePositionOpeningsAtCash([first, second]).map((o) => [o.account_id, o.cash_account_id])).toEqual([[position(), first]]);
    });
  });
});

describe("an install whose documents cover every position's whole history", () => {
  it("records nothing: settling every stock position of the synthetic person writes no row and no movement", () => {
    const counts = () =>
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM movements) AS movements, (SELECT MAX(id) FROM movements) AS last_movement,
                  (SELECT COUNT(*) FROM position_opening_holdings) AS holdings, (SELECT COUNT(*) FROM position_opening_evidence) AS evidence,
                  (SELECT COUNT(*) FROM app_messages WHERE condition_key LIKE 'position-opening:%') AS conditions`
        )
        .get();
    const stocks = db.prepare(`SELECT id FROM accounts WHERE equity_ticker IS NOT NULL ORDER BY id`).all() as { id: number }[];
    expect(stocks.length).toBeGreaterThan(0);
    const before = counts();
    expect(before).toMatchObject({ holdings: 0, evidence: 0, conditions: 0 });
    for (const { id } of stocks) expect(settlePositionOpening(id)).toBeNull();
    expect(counts()).toEqual(before);
    for (const { id } of stocks) {
      expect(positionOpeningHoldingDto(id)).toBeNull();
      expect(historyMissingBeforeDay(id)).toBeNull();
    }
  });
});
