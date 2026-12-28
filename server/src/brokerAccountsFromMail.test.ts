import { describe, expect, it } from "vitest";
import { equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { brokerDividendStatementKind, type BrokerNotification, type BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { applyBrokerDividendStatement } from "./brokerDividendStatementApply.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { db } from "./db.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { positionOpeningHolding } from "./positionOpeningHoldings.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

/** Two registered symbols no account holds: one bought in the mails on file, one whose purchase predates them. Both synthetic. */
const HELD_LATER = "ZZBUYTEST";
const NEVER_BOUGHT = "ZZOLDTEST";
const AT = "2098-05-12T16:00:00Z";
const AT_NEXT = "2098-05-13T16:00:00Z";

class Rollback extends Error {}

/** Run on an install with no broker account, then put everything back: the body's writes are rolled back. */
function onInstallWithoutBrokerAccounts(body: () => void): void {
  try {
    db.transaction(() => {
      // The synthetic person's own broker accounts hold other keys; any fixture another file left holding a role is cleared for the body.
      db.prepare(`DELETE FROM account_roles WHERE role = 'broker_cash'`).run();
      const registered = db.prepare(
        `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
         VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'yahoo', '2098-01-01T00:00:00.000Z')`
      );
      for (const ticker of [HELD_LATER, NEVER_BOUGHT]) registered.run(ticker, ticker);
      body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const mail = (n: Pick<BrokerNotification, "kind" | "subject"> & Partial<BrokerNotification>) => brokerNotification({ occurred_at: AT, ...n });
const send = (broker: "fintual" | "racional", notifications: BrokerNotification[]): BrokerNotificationsApplyDetails => applyBrokerNotifications({ broker, notifications });
const role = (param: string) => accountWithRoleOptional("broker_cash", param);
const importKeyOf = (id: number | null) => (db.prepare(`SELECT import_key FROM accounts WHERE id = ?`).get(id) as { import_key: string } | undefined)?.import_key;
const unitsHeld = (accountId: number) => equityShareUnitsThroughYmd(accountId, "2099-01-01");
const counts = () => db.prepare(`SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM movements) AS movements`).get();

describe("a broker's mail on an install with no broker account", () => {
  it("Fintual: the cash accounts and a bought position are created from the mails that state them; a second send changes nothing", () => {
    onInstallWithoutBrokerAccounts(() => {
      const mails = [
        mail({ kind: "wallet_funded", subject: "Compraste dólares", amount: 100, currency: "usd", clp_amount: 95_000 }),
        mail({ kind: "buy", subject: `Invertiste US $50 dólares en 2 acciones de ${HELD_LATER}`, ticker: HELD_LATER, amount: 50, units: "2", currency: "usd", occurred_at: AT_NEXT }),
      ];
      expect(role("fintual|clp")).toBeNull();
      const first = send("fintual", mails);
      expect(first.accounts_created?.map((a) => [a.name, a.import_key])).toEqual([
        ["Fintual CLP", "import:panel|kind=clp|key=fintual_clp"],
        ["Fintual USD", "import:panel|kind=usd|key=fintual_usd"],
      ]);
      expect(importKeyOf(role("fintual|clp"))).toBe("import:panel|kind=clp|key=fintual_clp");
      expect(importKeyOf(role("fintual|usd"))).toBe("import:panel|kind=usd|key=fintual_usd");
      expect(first.planned.map((r) => [r.kind, r.state])).toEqual([["wallet_funded", "new"], ["buy", "creates_account"]]);
      expect(first.written).toBe(2);
      const position = accountsWithEquityTicker(HELD_LATER);
      expect(position).toHaveLength(1);
      expect(importKeyOf(position[0]!)).toBe(`import:panel|ticker=${HELD_LATER}|key=${HELD_LATER.toLowerCase()}`);
      // Created empty: the only money in them is what the mails state.
      expect(db.prepare(`SELECT COUNT(*) AS n FROM valuations WHERE account_id IN (?, ?, ?)`).get(role("fintual|clp"), role("fintual|usd"), position[0]!)).toEqual({ n: 0 });

      const before = counts();
      const second = send("fintual", mails);
      expect(second.accounts_created).toBeUndefined();
      expect(second.written).toBe(0);
      expect(second.planned.map((r) => r.state)).toEqual(["duplicate", "duplicate"]);
      expect(counts()).toEqual(before);
    });
  });

  it("Fintual: a dividend and a sale of shares bought before the first document are booked, and the missing start is recorded", () => {
    onInstallWithoutBrokerAccounts(() => {
      const mails = [
        mail({ kind: "dividend", subject: `Recibiste un dividendo de ${NEVER_BOUGHT}`, ticker: NEVER_BOUGHT, amount: 1.5, currency: "usd" }),
        mail({ kind: "sell", subject: `Vendiste US $30 dólares de 1 acciones de ${NEVER_BOUGHT}`, ticker: NEVER_BOUGHT, amount: 30, units: "1", currency: "usd", occurred_at: AT_NEXT }),
        mail({ kind: "withdrawal_paid", subject: "Pagamos tu retiro de vitest meta nueva", goal_name: "vitest meta nueva", amount: 10_000, currency: "clp", units: "1.5", paid_to: "bank", occurred_at: AT_NEXT }),
      ];
      const details = send("fintual", mails);
      expect(details.planned.map((r) => [r.kind, r.state, r.code])).toEqual([
        ["dividend", "creates_account", undefined],
        ["sell", "creates_account", undefined],
        // The mail prints no destination account number: for a person, though its goal would be created by name.
        ["withdrawal_paid", "manual", undefined],
      ]);
      expect(details.written).toBe(2);
      const position = accountsWithEquityTicker(NEVER_BOUGHT);
      expect(position).toHaveLength(1);
      // The one share sold was held before the first document: recorded, and never a negative holding.
      expect(details.position_openings).toEqual([{ account_id: position[0]!, known_from_day: null, implied_units: 1 }]);
      expect(positionOpeningHolding(position[0]!)).toMatchObject({ basis: "implied", units: 1, closed_at: null });
      expect(unitsHeld(position[0]!)).toBe(0);
      expect(hasOpenAppMessage("position-opening:fintual")).toBe(true);

      const before = counts();
      const second = send("fintual", mails);
      expect(second.written).toBe(0);
      expect(second.planned.map((r) => r.state)).toEqual(["duplicate", "duplicate", "manual"]);
      expect(counts()).toEqual(before);
    });
  });

  it("Racional: cash accounts and positions are created; a sale of shares bought before the first document is booked, a split of unheld shares is refused", () => {
    onInstallWithoutBrokerAccounts(() => {
      const mails = [
        mail({ kind: "wallet_funded", subject: "Agregaste USD $100 a tu Billetera", amount: 100, currency: "usd", clp_amount: 95_000 }),
        mail({ kind: "buy", subject: `Invertiste en Vitest (${HELD_LATER})`, ticker: HELD_LATER, amount: 50, units: "2", price: 25, currency: "usd", occurred_at: AT_NEXT }),
        mail({ kind: "sell", subject: `Vendiste Vitest (${NEVER_BOUGHT})`, ticker: NEVER_BOUGHT, amount: 30, units: "1", price: 30, currency: "usd", occurred_at: AT_NEXT }),
        mail({ kind: "stock_split", subject: `ZZNOSPLIT tuvo una división de acciones`, ticker: "ZZNOSPLIT", units: "1", units_after: "10", occurred_at: AT_NEXT }),
      ];
      const first = send("racional", mails);
      expect(first.accounts_created?.map((a) => a.import_key)).toEqual(["import:panel|kind=clp|key=clp", "import:panel|kind=usd|key=usd"]);
      expect(importKeyOf(role("racional|usd"))).toBe("import:panel|kind=usd|key=usd");
      expect(first.planned.map((r) => [r.kind, r.state, r.code])).toEqual([
        ["wallet_funded", "new", undefined],
        ["buy", "creates_account", undefined],
        ["sell", "creates_account", undefined],
        ["stock_split", "manual", "position_history_missing"],
      ]);
      expect(first.planned[1]!.detail).toMatch(/brokerage_acciones/);
      expect(first.written).toBe(3);
      expect(accountsWithEquityTicker(HELD_LATER)).toHaveLength(1);
      const old = accountsWithEquityTicker(NEVER_BOUGHT);
      expect(first.position_openings).toEqual([{ account_id: old[0]!, known_from_day: null, implied_units: 1 }]);

      const before = counts();
      const second = send("racional", mails);
      expect(second.accounts_created).toBeUndefined();
      expect(second.written).toBe(0);
      expect(second.planned.map((r) => r.state)).toEqual(["duplicate", "duplicate", "duplicate", "manual"]);
      expect(counts()).toEqual(before);
    });
  });

  it("creates nothing beside an account of the same name that lacks the role, and refuses the send", () => {
    onInstallWithoutBrokerAccounts(() => {
      const group = db.prepare(`SELECT asset_group_id AS id FROM accounts LIMIT 1`).get() as { id: number };
      db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, 'racional usd', 'vitest:racional-by-hand')`).run(group.id);
      const before = counts();
      const buy = mail({ kind: "buy", subject: `Invertiste en Vitest (${HELD_LATER})`, ticker: HELD_LATER, amount: 50, units: "2", price: 25, currency: "usd" });
      expect(() => send("racional", [buy])).toThrow(IngestRefusal);
      expect(counts()).toEqual(before);
    });
  });

  it("a Fintual dividend document with no wallet account waits while recent, and writes nothing", () => {
    onInstallWithoutBrokerAccounts(() => {
      const dividend = { date: "2098-05-12", symbol: NEVER_BOUGHT, gross: 2, withholding: 0.3, net: 1.7, per_share: null, position_qty: null, record_date: null, withholding_rate_pct: null, withholding_jurisdiction: null, tax_country: null };
      const payload = brokerDividendStatementKind.payload.parse({
        broker: "fintual",
        document: { kind: "monthly_statement", name: "vitest-cartola.pdf", label: "2098-05" },
        dividends: [dividend],
        interest: [],
      });
      const waits = { history_gap: false, conflict: null, movement_id: null, outcome: null, waiting: expect.stringMatching(/no Fintual dollar wallet account/) };
      expect(applyBrokerDividendStatement(payload, "2098-06-01").dividends).toMatchObject([waits]);
      // Once old, the dividend is a gap; a recent one beside it still waits.
      const later = "2098-09-01";
      expect(applyBrokerDividendStatement(payload, later).dividends).toMatchObject([{ history_gap: true, conflict: null, movement_id: null, outcome: null }]);
      expect(applyBrokerDividendStatement({ ...payload, dividends: [dividend, { ...dividend, date: "2098-08-12" }] }, later).dividends).toMatchObject([{ history_gap: true }, waits]);
      // A document that prints no dividend has nothing to place.
      expect(applyBrokerDividendStatement({ ...payload, dividends: [] })).toEqual({ dividends: [] });
    });
  });
});
