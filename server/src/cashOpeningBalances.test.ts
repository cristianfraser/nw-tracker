import { describe, expect, it } from "vitest";
import { brokerBalancesKind, type BrokerNotification } from "nw-tracker-contracts";
import { hasOpenAppMessage, resolveAppMessages } from "./appMessages.js";
import { applyBrokerBalances } from "./brokerBalances.js";
import { fintualUsdAccountId } from "./brokerAdapter.js";
import { applyBrokerNotifications, settleBrokerCashOpenings } from "./brokerNotificationsApply.js";
import {
  brokerCashAccountIds,
  cashOpeningBalance,
  CashOpeningInputError,
  recordBrokerStatedCash,
  removeCashOpeningByHand,
  settleCashOpening,
  supplyCashOpeningByHand,
} from "./cashOpeningBalances.js";
import { reportCashOpenings } from "./cashOpeningCondition.js";
import { streamDebtPaymentsForAccount } from "./ccFacturacionStreamRate.js";
import { ccRevaluationCostByDate } from "./ccOwedWalk.js";
import { cashBalanceMissingBeforeDay, cashOpeningBalanceDto } from "./cashOpeningView.js";
import { recordUnbookedCash, unbookedCashOf } from "./brokerUnbookedCash.js";
import { buildCheckingStatement } from "./checkingStatement.js";
import { db } from "./db.js";
import { loadForeignCashCapitalSortFlows } from "./equityBrokerageCapitalFlows.js";
import { buildF22Draft } from "./f22/draft.js";
import { foreignFxTaxGainsForYear, type ForeignFxTaxGainsOptions } from "./f22/foreignFx.js";
import { foreignOutflowPesoCostByMovement } from "./foreignCashCostLots.js";
import { foreignCashScope, loadForeignWalkRows, loadUnbookedArrivals } from "./foreignCashLotWalk.js";
import type express from "express";
import { terminalErrorHandler } from "./terminalErrorHandler.js";
import { foreignCashTaxDisposalsFromRows } from "./foreignCashTaxLotEvents.js";
import { listedLedgerMovements } from "./latestMovements.js";
import { sumNativeThroughDate } from "./movementTransfer.js";
import { insertMovement } from "./movementWrites.js";
import { historyMissingBeforeDay } from "./positionOpeningView.js";
import type { OfficialIpcLookup } from "./siiOfficialIpc.js";
import { ForeignCashCostUnknownError } from "./taxLots.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** A registered synthetic symbol no account holds. */
const TICKER = "ZZCASHOPEN";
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
  brokerNotification({ ticker: TICKER, currency: "usd", message_id: `<vitest-cash-opening-${id}@test>`, ...n });
const buy = (id: string, d: number, units: number, amount: number) =>
  mail(id, { kind: "buy", subject: `Invertiste US $${amount} dólares en ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(d) });
const sell = (id: string, d: number, units: number, amount: number) =>
  mail(id, { kind: "sell", subject: `Vendiste US $${amount} dólares de ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(d) });

const send = (notifications: BrokerNotification[]) => applyBrokerNotifications({ broker: "fintual", notifications });
const wallet = () => fintualUsdAccountId();
/** A funding document: dollars that reached the wallet from outside. */
const fund = (d: number, usd: number) => {
  insertMovement({ accountId: wallet(), amount: usd, currency: "usd", occurredOn: day(d), note: "vitest cash opening funding", flowKind: "deposit", evidence: APP_EVIDENCE });
  return settleBrokerCashOpenings("fintual");
};
/** The balance by the movements' own days (the display reader counts a row dated after today from today). */
const balance = (d: number) => Math.round(sumNativeThroughDate(wallet(), day(d), "usd") * 100) / 100;
const entries = () => db.prepare(`SELECT occurred_on, amount_minor FROM movements WHERE flow_kind = 'opening_balance' AND account_id = ?`).all(wallet());

const conditionBody = () =>
  (db.prepare(`SELECT body FROM app_messages WHERE condition_key = 'cash-opening:fintual' ORDER BY id DESC LIMIT 1`).get() as { body: string }).body;

/** The wallet's ledger, its row and its condition: the same for any order of arrival. */
function ledger(): unknown {
  const movements = db
    .prepare(
      `SELECT occurred_on, flow_kind, amount_minor, currency, (account_id = @w) AS own, (from_account_id = @w) AS leaves
       FROM movements WHERE @w IN (account_id, from_account_id, to_account_id)
       ORDER BY occurred_on, flow_kind, amount_minor`
    )
    .all({ w: wallet() });
  const c = cashOpeningBalance(wallet());
  const row = c == null ? null : { first_day: c.first_day, shortfall_day: c.shortfall_day, basis: c.basis, amount: c.amount, closed_by: c.closed_by, has_entry: c.movement_id != null };
  return { movements, row, condition: hasOpenAppMessage("cash-opening:fintual") };
}

/** Two shares bought for 50 dollars, one sold for 20, four more bought for 100: no dollar of it funded on file. */
const story = () => [buy("b1", 5, 2, 50), sell("s1", 6, 1, 20), buy("b2", 8, 4, 100)];

describe("a broker cash account that spends money it never received on file", () => {
  it("books every purchase, never holds a negative balance, and records the least the documents prove", () => {
    onCleanInstall(() => {
      const details = send(story());
      expect(details.written).toBe(3);
      // 50 spent with nothing on file, 20 back, 100 spent: 130 were there before the first document.
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "implied", amount: 130, currency: "usd", first_day: day(5), shortfall_day: day(5), closed_at: null });
      expect(details.cash_openings).toEqual([{ account_id: wallet(), currency: "usd", first_day: day(5), implied_amount: 130 }]);
      expect(entries()).toEqual([{ occurred_on: day(5), amount_minor: 13_000 }]);
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(true);
      for (let d = 1; d <= 9; d += 1) expect(balance(d)).toBeGreaterThanOrEqual(0);
      expect([balance(4), balance(5), balance(6), balance(8)]).toEqual([0, 80, 100, 0]);
      expect(cashOpeningBalanceDto(wallet())).toMatchObject({
        first_day: day(5),
        missing: true,
        basis: "implied",
        amount: { value: 130, currency: "usd" },
        cost_applies: true,
        cost_known: false,
        by_hand: null,
      });
      expect(cashBalanceMissingBeforeDay(wallet())).toBe(day(5));
      expect(historyMissingBeforeDay(wallet())).toBe(day(5));
    });
  });

  it("gives the same ledger whatever order the mails arrive in, in one run or several", () => {
    const [b1, s1, b2] = story() as [BrokerNotification, BrokerNotification, BrokerNotification];
    const atOnce = onCleanInstall(() => {
      send([b1, s1, b2]);
      return ledger();
    });
    const reversed = onCleanInstall(() => {
      send([b2, s1, b1]);
      return ledger();
    });
    const acrossRuns = onCleanInstall(() => {
      send([b2]);
      send([b1]);
      send([s1]);
      // A run that repeats everything, and a settle with nothing new, change nothing.
      send([b1, s1, b2]);
      const before = db.prepare(`SELECT MAX(id) AS id FROM movements`).get();
      settleBrokerCashOpenings("fintual");
      expect(db.prepare(`SELECT MAX(id) AS id FROM movements`).get()).toEqual(before);
      return ledger();
    });
    expect(reversed).toEqual(atOnce);
    expect(acrossRuns).toEqual(atOnce);
  });

  it("shrinks when part of the funding arrives, and ends with its entry and its condition when all of it does", () => {
    const complete = onCleanInstall(() => {
      send([buy("b1", 5, 2, 50)]);
      fund(4, 80);
      fund(4, 50);
      send(story());
      return ledger();
    });
    onCleanInstall(() => {
      send(story());
      expect(fund(4, 80)).toEqual([{ account_id: wallet(), currency: "usd", first_day: day(4), implied_amount: 50 }]);
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "implied", amount: 50, first_day: day(4), shortfall_day: day(8) });
      expect(entries()).toEqual([{ occurred_on: day(4), amount_minor: 5_000 }]);
      expect(fund(4, 50)).toEqual([]);
      expect(cashOpeningBalance(wallet())).toBeNull();
      expect(entries()).toEqual([]);
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(false);
      expect(cashOpeningBalanceDto(wallet())).toBeNull();
      expect(historyMissingBeforeDay(wallet())).toBeNull();
      expect(ledger()).toEqual(complete);
    });
  });

  it("is sized by the broker's signed-in read: the cash it states less the movements on file", () => {
    onCleanInstall(() => {
      send(story());
      const payload = brokerBalancesKind.payload.parse({
        broker: "fintual",
        read_at: `${day(20)}T12:00:00-04:00`,
        balances: [{ currency: "usd", cash: 45, stated: {}, stated_at: `${day(20)}T12:00:00-04:00` }],
      });
      const read = applyBrokerBalances(payload, "vitest-cash-opening-read");
      // The documents moved −130 through the read; the broker holds 45: 175 were there before.
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "broker_read", amount: 175, closed_by: "broker_read", first_day: day(5) });
      expect(read.verdicts.find((v) => v.currency === "usd")).toMatchObject({ status: "ok", ledger_cash: 45, diff: 0 });
      // The read states no cost: the condition stays, and says what to enter.
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(true);
      expect(conditionBody()).toMatch(/the 175 USD the broker's read puts before 2098-06-05 has no purchase day and no pesos paid/);
      expect(conditionBody()).toMatch(/Enter the day it was bought and the pesos paid/);
      expect(conditionBody()).not.toMatch(/at least/);
      expect(cashOpeningBalanceDto(wallet())).toMatchObject({ missing: false, basis: "broker_read", cost_applies: true, cost_known: false });
      // A read that states less than the documents prove sizes nothing: the difference is the balance check's.
      applyBrokerBalances(
        brokerBalancesKind.payload.parse({ ...payload, read_at: `${day(21)}T12:00:00-04:00`, balances: [{ currency: "usd", cash: 0, stated: {}, stated_at: `${day(21)}T12:00:00-04:00` }] }),
        "vitest-cash-opening-read-2"
      );
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "broker_read", amount: 130 });
    });
  });

  it("takes the purchase day and pesos of a balance the broker's read stated, and a later read keeps them", () => {
    onCleanInstall(() => {
      send(story());
      const read = (d: number) =>
        applyBrokerBalances(
          brokerBalancesKind.payload.parse({
            broker: "fintual",
            read_at: `${day(d)}T12:00:00-04:00`,
            balances: [{ currency: "usd", cash: 45, stated: {}, stated_at: `${day(d)}T12:00:00-04:00` }],
          }),
          `vitest-cash-opening-cost-${d}`
        );
      read(20);
      expect(() => foreignFxTaxGainsForYear(2098, options, loadWallet)).toThrow(ForeignCashCostUnknownError);

      supplyCashOpeningByHand(wallet(), { amount: 175, acquired_on: day(2), cost: 157_500 });
      reportCashOpenings(["fintual"]);
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(false);
      const verdict = read(21).verdicts.find((v) => v.currency === "usd");
      expect(verdict).toMatchObject({ status: "ok", diff: 0 });
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "manual", amount: 175, manual_acquired_on: day(2), manual_cost: 157_500 });
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(false);
      expect(foreignFxTaxGainsForYear(2098, options, loadWallet).disposals[0]).toMatchObject({ amount: 50, costClp: 45_000 });
    });
  });

  it("ends with the broker's read when the money is pesos, which have no cost to enter", () => {
    onCleanInstall(() => {
      const pesos = demoBrokerCash().clp;
      const last = db.prepare(`SELECT MAX(occurred_on) AS d FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).get(pesos) as { d: string };
      const held = supplyCashOpeningByHand(pesos, { amount: 1000, acquired_on: null, cost: null });
      expect(held.basis).toBe("manual");
      // Spend past what is on file, so that without the entry the documents prove a shortfall.
      insertMovement({ accountId: pesos, amount: -900_000_000, currency: "clp", occurredOn: last.d, note: "vitest cash opening pesos", flowKind: "withdrawal", evidence: APP_EVIDENCE });
      removeCashOpeningByHand(pesos);
      reportCashOpenings(["racional"]);
      expect(hasOpenAppMessage("cash-opening:racional")).toBe(true);
      recordBrokerStatedCash(pesos, 5000, last.d);
      reportCashOpenings(["racional"]);
      expect(cashOpeningBalance(pesos)).toMatchObject({ basis: "broker_read", closed_by: "broker_read" });
      expect(hasOpenAppMessage("cash-opening:racional")).toBe(false);
    });
  });

  it("is supplied by hand, and a later document of the same money takes the entry's place", () => {
    onCleanInstall(() => {
      send(story());
      const id = wallet();
      const by = (amount: number, acquired_on: string | null, cost: number | null) => supplyCashOpeningByHand(id, { amount, acquired_on, cost });
      // No day, no pesos paid, less than the documents prove, a day after the first movement, a tenth of a cent: refused.
      expect(() => by(130, null, null)).toThrow(/acquired_on is required/);
      expect(() => by(130, null, 120_000)).toThrow(/acquired_on is required/);
      expect(() => by(130, day(2), null)).toThrow(/cost is required/);
      expect(() => by(100, day(2), 90_000)).toThrow(/at least 130 USD/);
      expect(() => by(130, day(6), 120_000)).toThrow(/on or before/);
      expect(() => by(130.001, day(2), 120_000)).toThrow(/smallest coin/);
      expect(cashOpeningBalance(id)).toMatchObject({ basis: "implied", amount: 130, manual_amount: null });

      by(150, day(2), 135_000);
      reportCashOpenings(["fintual"]);
      expect(cashOpeningBalance(id)).toMatchObject({ basis: "manual", amount: 150, first_day: day(2), closed_by: "manual" });
      expect(entries()).toEqual([{ occurred_on: day(2), amount_minor: 15_000 }]);
      expect(cashOpeningBalanceDto(id)).toMatchObject({
        missing: false,
        cost_known: true,
        cost_currency: "clp",
        by_hand: { amount: 150, acquired_on: day(2), cost: { value: 135_000, currency: "clp" } },
      });
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(false);
      expect(balance(9)).toBe(20);

      // The entry removed: back to what the documents prove.
      removeCashOpeningByHand(id);
      expect(cashOpeningBalance(id)).toMatchObject({ basis: "implied", amount: 130, closed_at: null });

      // Entered again, then the funding's document arrives: one arrival in the ledger, the document's.
      by(150, day(2), 135_000);
      fund(2, 150);
      expect(cashOpeningBalance(id)).toBeNull();
      expect(entries()).toEqual([]);
      expect(balance(9)).toBe(20);
    });
  });

  it("keeps an old entry of foreign money without its day or pesos in the condition until both are entered", () => {
    onCleanInstall(() => {
      send(story());
      const id = wallet();
      const typed = (acquiredOn: string | null) => {
        db.prepare(`UPDATE cash_opening_balances SET manual_amount_minor = 15000, manual_acquired_on = ?, manual_cost_minor = NULL, manual_cost_currency = NULL WHERE account_id = ?`).run(acquiredOn, id);
        resolveAppMessages("cash-opening:fintual");
        settleCashOpening(id);
        reportCashOpenings(["fintual"]);
      };
      typed(null);
      expect(cashOpeningBalance(id)).toMatchObject({ basis: "manual", amount: 150, closed_by: "manual", manual_acquired_on: null, manual_cost: null });
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(true);
      expect(conditionBody()).toMatch(/150 USD entered by hand has no purchase day and no pesos paid/);
      typed(day(2));
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(true);
      expect(conditionBody()).toMatch(/150 USD entered by hand has no pesos paid/);

      supplyCashOpeningByHand(id, { amount: 150, acquired_on: day(2), cost: 135_000 });
      reportCashOpenings(["fintual"]);
      expect(hasOpenAppMessage("cash-opening:fintual")).toBe(false);
    });
  });

  it("takes pesos without a day or a cost, as before", () => {
    onCleanInstall(() => {
      const pesos = demoBrokerCash().clp;
      const first = db.prepare(`SELECT MIN(occurred_on) AS d FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).get(pesos) as { d: string };
      const saved = supplyCashOpeningByHand(pesos, { amount: 1000, acquired_on: null, cost: null });
      expect(saved).toMatchObject({ basis: "manual", amount: 1000, first_day: first.d, manual_acquired_on: null, manual_cost: null });
      reportCashOpenings(["racional"]);
      expect(hasOpenAppMessage("cash-opening:racional")).toBe(false);
    });
  });

  it("is refused for an account that is no broker's cash, and for a cost on pesos", () => {
    const checking = db.prepare(`SELECT id FROM accounts WHERE id NOT IN (SELECT account_id FROM account_roles WHERE role = 'broker_cash') ORDER BY id LIMIT 1`).get() as { id: number };
    expect(() => supplyCashOpeningByHand(checking.id, { amount: 10, acquired_on: null, cost: null })).toThrow(CashOpeningInputError);
    onCleanInstall(() => {
      const pesos = demoBrokerCash().clp;
      expect(() => supplyCashOpeningByHand(pesos, { amount: 1000, acquired_on: "2001-01-01", cost: 1000 })).toThrow(CashOpeningInputError);
      expect(cashOpeningBalance(pesos)).toBeNull();
    });
  });
});

// The observado, whatever the day; the official IPC flat.
const observadoOn = () => 900;
const ipcLookup: OfficialIpcLookup = (month) => (month < "2096-01-01" || month > "2099-12-01" ? null : { variationPct: 0, indexPoints: 100, splicedRatio: null });
const options: ForeignFxTaxGainsOptions = { posture: "oficio_2573", purchaseCost: "pesos_paid", route: "idpc_1901", ipc: { latestMonth: "2099-12-01", lookup: ipcLookup } };
/** The tax walk over the wallet's stored rows alone, with the stored cost of its opening entry. */
const loadWallet = () => {
  const scope = foreignCashScope([wallet()]);
  return foreignCashTaxDisposalsFromRows({
    scope,
    rows: loadForeignWalkRows(scope),
    requests: [],
    unbooked: loadUnbookedArrivals(scope),
    eventTimes: new Map(),
    posture: "oficio_2573",
    purchaseCost: "pesos_paid",
    observadoOn,
    openingCostClp: (movementId) => {
      const row = cashOpeningBalance(wallet());
      if (row?.movement_id !== movementId) throw new Error(`movement ${movementId} is not the wallet's opening entry`);
      return row.basis === "manual" && row.manual_acquired_on != null ? row.manual_cost : null;
    },
  });
};

describe("what each reader makes of the balance held before the documents", () => {
  it("gives the tax pages no cost for it: the year that uses it is refused until the cost is stated, the others compute", () => {
    onCleanInstall(() => {
      send(story());
      // Without the entry the walk had no dollars for the first purchase and refused every year.
      expect(loadWallet().disposals.map((d) => [d.date, d.units, d.costUnknownUnits ?? 0])).toEqual([
        [day(5), 50, 50],
        [day(8), 100, 80],
      ]);
      expect(() => foreignFxTaxGainsForYear(2098, options, loadWallet)).toThrow(ForeignCashCostUnknownError);
      expect(foreignFxTaxGainsForYear(2097, options, loadWallet).disposals).toEqual([]);
      expect(foreignFxTaxGainsForYear(2099, options, loadWallet).disposals).toEqual([]);

      supplyCashOpeningByHand(wallet(), { amount: 130, acquired_on: day(2), cost: 110_500 });
      const year = foreignFxTaxGainsForYear(2098, options, loadWallet);
      // 130 dollars for 110.500 pesos: 850 each. 50 of them, then the other 80 with the sale's 20 at the observado.
      expect(year.disposals.map((d) => [d.amount, d.costClp])).toEqual([
        [50, 42_500],
        [100, 80 * 850 + 20 * 900],
      ]);
    });
  });

  it("holds back the F22 draft of the year that uses it only until its day and pesos are entered", () => {
    onCleanInstall(() => {
      const on = (d: number) => `2022-06-${String(d).padStart(2, "0")}`;
      // What a draft of a year the synthetic person does not reach needs: rolled back with the rest.
      for (let m = 1; m <= 12; m += 1) {
        db.prepare(`INSERT OR IGNORE INTO ipc_official_monthly (month, variation_pct, index_points) VALUES (?, 0, 100)`).run(`2022-${String(m).padStart(2, "0")}-01`);
      }
      db.prepare(`INSERT OR IGNORE INTO utm_daily (date, utm_clp) VALUES ('2022-12-01', 60000)`).run();
      db.prepare(`INSERT OR IGNORE INTO fx_daily_bcentral (date, clp_per_usd) VALUES ('2022-06-01', 900), ('2023-01-03', 870)`).run();
      send(story().map((n) => ({ ...n, occurred_at: n.occurred_at.replace("2098-", "2022-") })));
      const draft = () => buildF22Draft(2023, "2026-06-01", { foreignFx: { purchaseCost: "pesos_paid", load: loadWallet } });
      expect(draft).toThrow(ForeignCashCostUnknownError);
      supplyCashOpeningByHand(wallet(), { amount: 130, acquired_on: on(2), cost: 110_500 });
      expect(draft().foreignFx.disposals.map((d) => [d.date, d.amount, d.costClp])).toEqual([
        [on(5), 50, 42_500],
        [on(8), 100, 80 * 850 + 20 * 900],
      ]);
    });
  });

  it("counts it in the balance and as the capital the account starts with, and lists it nowhere as a movement", () => {
    onCleanInstall(() => {
      send(story());
      const id = wallet();
      const entry = cashOpeningBalance(id)!.movement_id!;
      const flows = loadForeignCashCapitalSortFlows([id]).get(id) ?? [];
      // Capital in on its day, in its own dollars, and the trades' own legs: the account's P/L stays nil.
      expect(flows.filter((f) => f.tie === `u:${entry}:${id}`).map((f) => [f.occurred_on, f.amt > 0, f.capital_kind])).toEqual([[day(5), true, "usd_reference"]]);
      expect(listedLedgerMovements().some((r) => r.id === entry)).toBe(false);
      const statement = buildCheckingStatement(id, {});
      const line = statement.months.flatMap((m) => m.rows).find((r) => r.movement_id === entry);
      expect(line).toMatchObject({ kind: "other", income_kind: null, vendor: null, type_name: { key: "opening_balance" } });
    });
  });

  it("gives a card payment made with it no peso cost, instead of a zero or the day's rate", () => {
    onCleanInstall(() => {
      send(story());
      const card = db.prepare(`SELECT account_id AS id FROM credit_card_account_config ORDER BY account_id LIMIT 1`).get() as { id: number };
      fund(9, 40);
      const known = insertMovement({ fromAccountId: wallet(), toAccountId: card.id, amount: 30, currency: "usd", occurredOn: day(10), note: "vitest card payment", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
      const costs = foreignOutflowPesoCostByMovement();
      expect(costs.get(known)!.clp).toBeGreaterThan(0);
      const purchase = db.prepare(`SELECT id FROM movements WHERE flow_kind = 'stock_buy' AND from_account_id = ? AND occurred_on = ?`).get(wallet(), day(5)) as { id: number };
      expect(costs.get(purchase.id)).toMatchObject({ amount: 50, clp: null, lots: [{ source: "market", amount: 50, clp: null }] });
    });
  });

  it("lets a card paid with it keep the day's rate: the payment states none, and the card's daily cost still computes", () => {
    onCleanInstall(() => {
      const card = db.prepare(`SELECT account_id AS id FROM credit_card_account_config ORDER BY account_id LIMIT 1`).get() as { id: number };
      send(story());
      // The story ends with nothing left: all 30 dollars of the payment are of unknown cost.
      const paid = insertMovement({ fromAccountId: wallet(), toAccountId: card.id, amount: 30, currency: "usd", occurredOn: day(9), note: "vitest card payment", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
      settleBrokerCashOpenings("fintual");
      expect(cashOpeningBalance(wallet())).toMatchObject({ basis: "implied", amount: 160 });
      expect(foreignOutflowPesoCostByMovement().get(paid)!.clp).toBeNull();
      expect(streamDebtPaymentsForAccount(card.id, "usd", "clp").filter((p) => p.date_iso === day(9))).toEqual([{ date_iso: day(9), amount: 30, paid: { amount: 30, currency: "usd" } }]);
      expect(() => ccRevaluationCostByDate(card.id, "clp")).not.toThrow();
    });
  });

  it("takes no balance from before for dollars a sale waiting for its ticker brought in, and the walks give what they paid no cost until it books", () => {
    onCleanInstall(() => {
      const card = db.prepare(`SELECT account_id AS id FROM credit_card_account_config ORDER BY account_id LIMIT 1`).get() as { id: number };
      const waiting = { ...sell("s1", 6, 1, 40), ticker: null, fund_name: "Vitest Company Nobody Lists" };
      const spent = buy("b2", 8, 4, 45);
      send([waiting]);
      fund(5, 10);
      send([waiting, spent]);
      expect(cashOpeningBalance(wallet())).toBeNull();
      expect(balance(8)).toBe(-35);
      const purchase = () => (db.prepare(`SELECT id FROM movements WHERE flow_kind = 'stock_buy' AND from_account_id = ? AND occurred_on = ?`).get(wallet(), day(8)) as { id: number }).id;
      insertMovement({ fromAccountId: wallet(), toAccountId: card.id, amount: 5, currency: "usd", occurredOn: day(9), note: "vitest card payment", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
      expect(foreignOutflowPesoCostByMovement().get(purchase())!.clp).toBeNull();

      // The answer: the same mail books, and nothing of the wait is left.
      send([{ ...waiting, ticker: TICKER }, spent]);
      expect(cashOpeningBalance(wallet())).toBeNull();
      expect(balance(8)).toBe(5);
      expect(foreignOutflowPesoCostByMovement().get(purchase())!.clp).toBeGreaterThan(0);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM broker_unbooked_cash`).get()).toEqual({ n: 0 });
    });
  });

  it("counts a sale that waits in a mail and in the broker's list once, on its earlier day, and two sales as two", () => {
    onCleanInstall(() => {
      const row = (document_key: string, d: number, amount: number | null) => ({ document_key, flow_kind: "stock_sell" as const, occurred_on: day(d), currency: "usd", direction: "in" as const, amount });
      const state = (kind: "mail" | "list", rows: ReturnType<typeof row>[]) => recordUnbookedCash("racional", kind, new Set(rows.map((r) => r.document_key)), rows);
      state("mail", [row("m1", 6, 40)]);
      state("list", [row("l1", 5, 40), row("l2", 7, 40), row("l3", 7, null)]);
      expect(unbookedCashOf("racional", "usd")).toEqual([
        { day: day(5), direction: "in", minor: 4000 },
        { day: day(7), direction: "in", minor: 4000 },
        { day: day(7), direction: "in", minor: null },
      ]);
    });
  });

  it("drops a held sale the moment another document or a person books it, in either order, and reads the overdraft again", () => {
    const held = { ...sell("s1", 6, 1, 40), ticker: null, fund_name: "Vitest Company Nobody Lists" };
    const position = () => (db.prepare(`SELECT to_account_id AS id FROM movements WHERE flow_kind = 'stock_buy' AND from_account_id = ? AND occurred_on = ?`).get(wallet(), day(5)) as { id: number }).id;
    const byHand = () => insertMovement({ fromAccountId: position(), toAccountId: wallet(), amount: 40, currency: "usd", unitsDelta: 1, occurredOn: day(7), note: "vitest hand sale", flowKind: "stock_sell", evidence: APP_EVIDENCE });
    const waiting = () => (db.prepare(`SELECT COUNT(*) AS n FROM broker_unbooked_cash`).get() as { n: number }).n;
    onCleanInstall(() => {
      send([buy("b0", 5, 1, 10), held, buy("b2", 8, 4, 45)]);
      expect([waiting(), cashOpeningBalance(wallet())?.amount]).toEqual([1, 15]);
      // A deposit of the same money is no sale: 15 of the 40 it brings were short.
      fund(9, 40);
      expect(waiting()).toBe(1);
      byHand();
      settleBrokerCashOpenings("fintual");
      // 40 in once, not twice: 55 spent leave 15 to have been there before.
      expect([waiting(), cashOpeningBalance(wallet())?.amount]).toEqual([0, 15]);
      // The mail that still waits is sent again: its money is on file.
      send([buy("b0", 5, 1, 10), held, buy("b2", 8, 4, 45)]);
      expect([waiting(), cashOpeningBalance(wallet())?.amount]).toEqual([0, 15]);
    });
    // A sale of the same money that has its own mail is another.
    onCleanInstall(() => {
      send([sell("s0", 7, 1, 40), held]);
      expect(waiting()).toBe(1);
    });
  });

  it("answers a tax year that uses money still waiting with 409, its currency and that it waits, never with a figure", () => {
    onCleanInstall(() => {
      send([{ ...sell("s1", 6, 1, 40), ticker: null, fund_name: "Vitest Company Nobody Lists" }, buy("b2", 8, 4, 40)]);
      let thrown: unknown;
      try {
        foreignFxTaxGainsForYear(2098, options, loadWallet);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ForeignCashCostUnknownError);
      const answer: { status?: number; body?: unknown } = {};
      const res = {
        headersSent: false,
        status(code: number) {
          answer.status = code;
          return this;
        },
        json(body: unknown) {
          answer.body = body;
        },
      };
      terminalErrorHandler(thrown, { method: "GET", baseUrl: "", route: { path: "/api/f22" } } as unknown as express.Request, res as unknown as express.Response, () => undefined);
      expect(answer).toMatchObject({ status: 409, body: { code: "cost_basis_unknown", currency: "usd", waits: true } });
    });
  });

  it("refuses a hand entry a document on file already is, and a cost that is no whole number of pesos", () => {
    onCleanInstall(() => {
      send(story());
      fund(4, 60);
      expect(() => supplyCashOpeningByHand(wallet(), { amount: 60, acquired_on: day(4), cost: 54_000 })).toThrow(/already brings in/);
      expect(() => supplyCashOpeningByHand(wallet(), { amount: 70, acquired_on: day(2), cost: 60_000.5 })).toThrow(/whole number of pesos/);
    });
  });
});

/** The synthetic person's broker cash accounts, declared a broker's as an import would declare them. */
function demoBrokerCash(): { clp: number; usd: number } {
  const id = (key: string) => (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(key) as { id: number }).id;
  const clp = id("import:panel|kind=clp|key=broker_clp");
  const usd = id("import:panel|kind=usd|key=broker_usd");
  const role = db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', ?)`);
  role.run(clp, "racional|clp");
  role.run(usd, "racional|usd");
  return { clp, usd };
}

describe("an install whose documents fund everything its broker cash spent", () => {
  it("records nothing: settling every broker cash account of the synthetic person writes no row and no movement", () => {
    const counts = () =>
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM movements) AS movements, (SELECT MAX(id) FROM movements) AS last_movement,
                  (SELECT COUNT(*) FROM movements WHERE flow_kind = 'opening_balance') AS entries,
                  (SELECT COUNT(*) FROM cash_opening_balances) AS balances,
                  (SELECT COUNT(*) FROM app_messages WHERE condition_key LIKE 'cash-opening:%') AS conditions`
        )
        .get();
    const before = counts();
    // The log of messages keeps the ones other files raised and resolved: only that this run adds none is asserted.
    expect(before).toMatchObject({ entries: 0, balances: 0 });
    onCleanInstall(() => {
      const { clp, usd } = demoBrokerCash();
      expect(brokerCashAccountIds("racional").sort()).toEqual([clp, usd].sort());
      // Both hold movements: the proof is not an empty ledger.
      for (const id of [clp, usd]) expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).get(id)).not.toEqual({ n: 0 });
      for (const id of [clp, usd]) expect(settleCashOpening(id)).toBeNull();
      expect(settleBrokerCashOpenings("racional")).toEqual([]);
      expect(counts()).toEqual(before);
      for (const id of [clp, usd]) {
        expect(cashOpeningBalanceDto(id)).toBeNull();
        expect(historyMissingBeforeDay(id)).toBeNull();
      }
    });
  });
});
